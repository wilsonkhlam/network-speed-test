package main

import (
	"encoding/binary"
	"flag"
	"fmt"
	"log"
	"net"
	"os"
	"sort"
	"time"
)

// packetSize stays under typical 1500-byte MTU to avoid IP fragmentation,
// which would skew packet-loss measurements.
const packetSize = 1400

func main() {
	server := flag.String("server", "127.0.0.1:8081", "UDP server address (host:port)")
	duration := flag.Duration("duration", 10*time.Second, "test duration")
	mode := flag.String("mode", "throughput", "test mode: throughput | latency")
	rate := flag.Int("rate", 0, "packets/sec cap (0 = flood; throughput mode only)")
	flag.Parse()

	addr, err := net.ResolveUDPAddr("udp", *server)
	if err != nil {
		log.Fatalf("resolve %q: %v", *server, err)
	}
	conn, err := net.DialUDP("udp", nil, addr)
	if err != nil {
		log.Fatalf("dial %q: %v", *server, err)
	}
	defer conn.Close()

	// Larger socket buffers — default ~200 KB is too small when flooding at
	// gigabit rates and the kernel will drop packets before they hit the wire.
	if err := conn.SetWriteBuffer(4 << 20); err != nil {
		log.Printf("warning: SetWriteBuffer: %v", err)
	}
	if err := conn.SetReadBuffer(4 << 20); err != nil {
		log.Printf("warning: SetReadBuffer: %v", err)
	}

	switch *mode {
	case "throughput":
		runThroughput(conn, *duration, *rate)
	case "latency":
		runLatency(conn, *duration)
	default:
		fmt.Fprintf(os.Stderr, "unknown mode %q (use throughput or latency)\n", *mode)
		os.Exit(2)
	}
}

func runThroughput(conn *net.UDPConn, duration time.Duration, rate int) {
	// Reset server-side counters.
	if _, err := conn.Write([]byte{'X'}); err != nil {
		log.Fatalf("reset: %v", err)
	}
	time.Sleep(100 * time.Millisecond)

	pkt := make([]byte, packetSize)
	pkt[0] = 'S'

	var seq uint64
	sent := 0
	end := time.Now().Add(duration)

	var interval time.Duration
	var nextSend time.Time
	if rate > 0 {
		interval = time.Second / time.Duration(rate)
		nextSend = time.Now()
	}

	for time.Now().Before(end) {
		binary.BigEndian.PutUint64(pkt[1:9], seq)
		seq++
		if _, err := conn.Write(pkt); err != nil {
			log.Fatalf("write: %v", err)
		}
		sent++
		if rate > 0 {
			nextSend = nextSend.Add(interval)
			if d := time.Until(nextSend); d > 0 {
				time.Sleep(d)
			}
		}
	}

	// Query for summary. Retry a few times in case the response datagram is lost.
	resp := make([]byte, 17)
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	got := false
	for i := 0; i < 5 && !got; i++ {
		if _, err := conn.Write([]byte{'Q'}); err != nil {
			log.Fatalf("query: %v", err)
		}
		n, err := conn.Read(resp)
		if err == nil && n == 17 && resp[0] == 'R' {
			got = true
		}
	}
	if !got {
		fmt.Println("error: no response from server (timed out waiting for summary)")
		os.Exit(1)
	}

	received := binary.BigEndian.Uint64(resp[1:9])
	receivedBytes := binary.BigEndian.Uint64(resp[9:17])

	lost := uint64(sent) - received
	lossPct := 0.0
	if sent > 0 {
		lossPct = float64(lost) / float64(sent) * 100
	}
	mbps := float64(receivedBytes) * 8 / duration.Seconds() / 1e6
	pps := float64(received) / duration.Seconds()

	fmt.Printf("UDP throughput test  %s  →  %s\n", conn.LocalAddr(), conn.RemoteAddr())
	fmt.Printf("  duration:         %s\n", duration)
	fmt.Printf("  packets sent:     %d\n", sent)
	fmt.Printf("  packets received: %d\n", received)
	fmt.Printf("  packet loss:      %.2f%%\n", lossPct)
	fmt.Printf("  throughput:       %.2f Mbps  (%.0f packets/sec)\n", mbps, pps)
}

func runLatency(conn *net.UDPConn, duration time.Duration) {
	pkt := make([]byte, 64)
	pkt[0] = 'P'

	resp := make([]byte, 64)
	var rtts []time.Duration
	end := time.Now().Add(duration)
	for time.Now().Before(end) {
		binary.BigEndian.PutUint64(pkt[1:9], uint64(len(rtts)))
		start := time.Now()
		if _, err := conn.Write(pkt); err != nil {
			log.Fatalf("write: %v", err)
		}
		// Per-read deadline (absolute) — refreshed each iteration, since the
		// socket deadline does not reset between Reads.
		_ = conn.SetReadDeadline(time.Now().Add(1 * time.Second))
		if _, err := conn.Read(resp); err != nil {
			log.Printf("read: %v", err)
			time.Sleep(50 * time.Millisecond)
			continue
		}
		rtts = append(rtts, time.Since(start))
		time.Sleep(50 * time.Millisecond) // ~20 samples/sec
	}

	if len(rtts) == 0 {
		fmt.Println("no successful probes (server reachable?)")
		os.Exit(1)
	}

	sorted := append([]time.Duration{}, rtts...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i] < sorted[j] })

	var sum time.Duration
	for _, r := range rtts {
		sum += r
	}
	avg := sum / time.Duration(len(rtts))

	var jitterSum time.Duration
	for i := 1; i < len(rtts); i++ {
		d := rtts[i] - rtts[i-1]
		if d < 0 {
			d = -d
		}
		jitterSum += d
	}
	jitter := jitterSum / time.Duration(len(rtts)-1)

	fmt.Printf("UDP latency test  %s  →  %s   (%d samples)\n", conn.LocalAddr(), conn.RemoteAddr(), len(rtts))
	fmt.Printf("  min:    %s\n", sorted[0])
	fmt.Printf("  avg:    %s\n", avg)
	fmt.Printf("  max:    %s\n", sorted[len(sorted)-1])
	fmt.Printf("  median: %s\n", sorted[len(sorted)/2])
	fmt.Printf("  jitter: %s\n", jitter)
}
