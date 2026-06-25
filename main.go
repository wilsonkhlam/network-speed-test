package main

import (
	"crypto/rand"
	"embed"
	"encoding/binary"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
)

const version = "1.0.0"

// payloadSize is the size of the reusable random download buffer. 1 MiB strikes
// a balance between syscall overhead (fewer, larger writes) and per-connection
// memory. Generating it once at startup avoids per-request crypto/rand cost,
// which would otherwise cap measured throughput well below the wire speed.
const payloadSize = 1 << 20

// embeddedStatic bundles static/ into the binary so the executable is fully
// self-contained — copy it anywhere and it runs without the source tree.
//
//go:embed static
var embeddedStatic embed.FS

var (
	payload    = make([]byte, payloadSize)
	staticRoot fs.FS
	httpPort   int
	udpPort    int
)

func init() {
	if _, err := rand.Read(payload); err != nil {
		log.Fatalf("filling payload buffer: %v", err)
	}
	sub, err := fs.Sub(embeddedStatic, "static")
	if err != nil {
		log.Fatalf("embed sub: %v", err)
	}
	staticRoot = sub
}

func main() {
	flag.IntVar(&httpPort, "http-port", 8080, "HTTP listen port")
	flag.IntVar(&udpPort, "udp-port", 8081, "UDP listen port")
	flag.Parse()

	mux := http.NewServeMux()
	mux.HandleFunc("/", indexHandler)
	mux.Handle("/static/", http.StripPrefix("/static/", http.FileServer(http.FS(staticRoot))))
	mux.HandleFunc("/api/ping", pingHandler)
	mux.HandleFunc("/api/download", downloadHandler)
	mux.HandleFunc("/api/upload", uploadHandler)
	mux.HandleFunc("/api/info", infoHandler)
	mux.HandleFunc("/ws", wsHandler)

	go startUDPServer(udpPort)

	log.Printf("speed-test %s", version)
	log.Printf("HTTP listening on http://0.0.0.0:%d", httpPort)
	log.Printf("UDP  listening on udp://0.0.0.0:%d", udpPort)
	printLANIPs()

	srv := &http.Server{
		Addr:    fmt.Sprintf("0.0.0.0:%d", httpPort),
		Handler: mux,
	}
	if err := srv.ListenAndServe(); err != nil {
		log.Fatalf("http server: %v", err)
	}
}

func indexHandler(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path != "/" {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	http.ServeFileFS(w, r, staticRoot, "index.html")
}

func pingHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(map[string]int64{"t": time.Now().UnixMilli()})
}

// downloadHandler streams the random payload in a loop until the client closes
// the connection. The client (browser) measures total bytes received over a
// fixed-duration window, then aborts via AbortController. We deliberately do
// not set Content-Length so the response is chunked and streamed.
func downloadHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Encoding", "identity")
	w.Header().Set("Cache-Control", "no-store")
	flusher, _ := w.(http.Flusher)
	ctx := r.Context()
	for {
		select {
		case <-ctx.Done():
			return
		default:
		}
		if _, err := w.Write(payload); err != nil {
			return
		}
		if flusher != nil {
			flusher.Flush()
		}
	}
}

// uploadHandler drains the request body to /dev/null and reports how many bytes
// were received. Errors are tolerated — the client aborts mid-stream to end the
// timed window, which surfaces as a read error here.
func uploadHandler(w http.ResponseWriter, r *http.Request) {
	n, _ := io.Copy(io.Discard, r.Body)
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]int64{"received": n})
}

func infoHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"version":  version,
		"httpPort": httpPort,
		"udpPort":  udpPort,
	})
}

// wsHandler accepts a WebSocket connection and echoes back any message it
// receives. The browser uses this for low-overhead ping measurement: it
// sends a small payload and times how long the echo takes to come back.
// Unlike HTTP ping, there's no per-message header parsing or repeated TCP
// round trips — the upgrade happens once, then every ping is a single WS frame
// each way. Coder/websocket's default origin check rejects cross-origin
// connections, which is what we want for an internal LAN tool.
func wsHandler(w http.ResponseWriter, r *http.Request) {
	c, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer c.CloseNow()

	ctx := r.Context()
	for {
		_, data, err := c.Read(ctx)
		if err != nil {
			return
		}
		if err := c.Write(ctx, websocket.MessageText, data); err != nil {
			return
		}
	}
}

// startUDPServer runs a simple echo/count UDP protocol used by cmd/udpclient
// for true UDP throughput and latency measurement. Browsers can't open UDP
// sockets, so this is CLI-only.
//
// Packet format:
//   byte 0    opcode: 'P' probe (echo), 'S' stream (count), 'Q' query, 'X' reset
//   byte 1+   opaque payload (probe echoes it back verbatim)
// Query response: 'R' + uint64 packets + uint64 bytes (big-endian)
func startUDPServer(port int) {
	addr := fmt.Sprintf("0.0.0.0:%d", port)
	pc, err := net.ListenPacket("udp", addr)
	if err != nil {
		log.Fatalf("udp listen: %v", err)
	}
	defer pc.Close()

	var packets, bytes uint64
	buf := make([]byte, 65507)
	for {
		n, peer, err := pc.ReadFrom(buf)
		if err != nil {
			log.Printf("udp read: %v", err)
			continue
		}
		if n < 1 {
			continue
		}
		switch buf[0] {
		case 'P':
			_, _ = pc.WriteTo(buf[:n], peer)
		case 'S':
			atomic.AddUint64(&packets, 1)
			atomic.AddUint64(&bytes, uint64(n))
		case 'Q':
			resp := make([]byte, 17)
			resp[0] = 'R'
			binary.BigEndian.PutUint64(resp[1:9], atomic.LoadUint64(&packets))
			binary.BigEndian.PutUint64(resp[9:17], atomic.LoadUint64(&bytes))
			_, _ = pc.WriteTo(resp, peer)
		case 'X':
			atomic.StoreUint64(&packets, 0)
			atomic.StoreUint64(&bytes, 0)
		}
	}
}

func printLANIPs() {
	ifaces, err := net.Interfaces()
	if err != nil {
		return
	}
	log.Printf("Reachable from other devices on the same LAN:")
	any := false
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, _ := iface.Addrs()
		for _, addr := range addrs {
			var ip net.IP
			switch v := addr.(type) {
			case *net.IPNet:
				ip = v.IP
			case *net.IPAddr:
				ip = v.IP
			}
			if ip == nil || ip.IsLoopback() || ip.To4() == nil {
				continue
			}
			log.Printf("  http://%s:%d  (%s)", ip, httpPort, iface.Name)
			any = true
		}
	}
	if !any {
		log.Printf("  (no non-loopback IPv4 interfaces found)")
	}
}
