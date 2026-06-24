# speed-test

A self-hosted, browser-based network speed test for measuring latency, jitter, download, and upload speeds on your internal network. Runs as a single Go binary, accessible from any device on the same LAN — including your phone.

## What it measures

| Metric   | How                                                                  | Units      |
|----------|----------------------------------------------------------------------|------------|
| Ping     | Median RTT of 15 small HTTP requests (first sample discarded)        | ms         |
| Jitter   | Mean of consecutive ping deltas (RFC 3550 definition)                | ms         |
| Download | 6 parallel HTTP streams for 10 s; total bytes ÷ elapsed              | Mbps       |
| Upload   | 4 parallel HTTP POSTs of 8 MiB chunks for 10 s; total bytes ÷ elapsed | Mbps       |
| UDP      | Separate CLI client (browsers can't open UDP sockets)                | Mbps + ppps + loss |

## Run the server

```bash
go run main.go
```

On startup it prints the addresses it's reachable at, including the LAN IPs you can use from a phone:

```
speed-test 1.0.0
HTTP listening on http://0.0.0.0:8080
UDP  listening on udp://0.0.0.0:8081
Reachable from other devices on the same LAN:
  http://192.168.1.42:8080  (en0)
```

Open the URL from any device on the same Wi-Fi. Click **Start Test**.

### Custom ports

```bash
go run main.go -http-port 9000 -udp-port 9001
```

## Build a binary

```bash
go build -o speed-test .
./speed-test
```

The frontend (`static/`) is embedded into the binary via `//go:embed`, so the
executable is fully self-contained — copy it to any machine or directory and it
runs without the source tree.

## Find your machine's IP

```bash
# macOS
ipconfig getifaddr en0     # Wi-Fi
ipconfig getifaddr en1     # Wired (sometimes)

# Linux
ip -4 addr show | grep inet | grep -v 127.0.0.1
```

The server prints these automatically on startup.

## UDP throughput / latency test

The web UI runs over HTTP (TCP). For real UDP measurements — useful for assessing packet loss under load or measuring raw packet-per-second rates — use the bundled CLI client.

```bash
# Throughput test (default): floods packets, server reports received count + bytes
go run ./cmd/udpclient -server 192.168.1.42:8081 -mode throughput -duration 10s

# Rate-limited (avoid saturating the link): cap packets/sec
go run ./cmd/udpclient -server 192.168.1.42:8081 -mode throughput -duration 10s -rate 1000

# Latency test: 20 probes/sec, reports min/avg/max/median/jitter
go run ./cmd/udpclient -server 192.168.1.42:8081 -mode latency -duration 5s
```

Flags:

| Flag       | Default              | Description                            |
|------------|----------------------|----------------------------------------|
| `-server`  | `127.0.0.1:8081`     | Target UDP server (`host:port`)        |
| `-duration`| `10s`                | Test duration                          |
| `-mode`    | `throughput`         | `throughput` or `latency`              |
| `-rate`    | `0`                  | Packets/sec cap (0 = flood; throughput only) |

## How accurate is this?

The download payload is a single 1 MiB random buffer generated once at startup and reused for every request. This avoids the CPU cost of regenerating random data per request, which would otherwise cap measured throughput well below the wire speed on fast machines.

HTTP compression is explicitly disabled (`Accept-Encoding: identity`) on download so the byte count reflects what actually crossed the network.

On localhost you should see download speeds in the hundreds of Mbps to low Gbps; on Wi-Fi a few hundred Mbps; on wired gigabit, near 1 Gbps.

## Project layout

```
.
├── main.go              # HTTP server + UDP listener
├── cmd/udpclient/       # UDP CLI client
├── static/              # Frontend (HTML/CSS/JS, no framework, no build step)
│   ├── index.html
│   ├── styles.css
│   └── app.js
└── go.mod
```

## Notes & caveats

- HTTP/1.1 only (no TLS). For internal LAN use this is fine; don't expose it to the public internet without adding TLS and auth.
- The UDP server tracks packet counts in a single global counter, so two clients testing simultaneously would corrupt each other's results. For internal one-user-at-a-time use this is acceptable.
- Browser limits you to 6 concurrent connections per origin under HTTP/1.1, which is why the download test uses 6 parallel streams.
