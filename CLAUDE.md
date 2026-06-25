# CLAUDE.md

Guidance for Claude when working in this repository.

## What this is

A self-hosted network speed test for internal LAN use. Single Go binary serves a
browser-based UI (vanilla HTML/CSS/JS, no framework) that measures latency, jitter,
download, and upload over HTTP. A separate Go CLI client measures true UDP throughput
and latency — browsers can't open UDP sockets.

## Run

```bash
go run main.go                              # default: HTTP 8080, UDP 8081
go run main.go -http-port 18080 -udp-port 18081   # alt ports
```

The server prints reachable LAN IPs on startup.

## Build

```bash
go build -o speed-test .
go build -o udpclient ./cmd/udpclient
```

## Important constraints

- **Port 8080 is taken on the dev machine** by a Java process (PID varies). For local
  testing always use `-http-port 18080 -udp-port 18081` or pick another free port.
  Never kill that Java process — it's not ours.
- **No TLS / no HTTP/2.** Internal LAN only. HTTP/1.1 with parallel connections is
  sufficient and keeps the binary dependency-free.
- **Go deps: standard library only, with one exception** — `github.com/coder/websocket`
  (zero transitive deps) for low-overhead WebSocket ping, since browsers can't get
  sub-millisecond RTT accuracy over plain HTTP. Adding further deps requires a strong
  reason and should be flagged to the user.

## Architecture

- `main.go` — HTTP server (ping/download/upload/info/ws handlers) + UDP listener goroutine
  in one file. The download payload is a 1 MiB random buffer generated once at startup
  and reused — this is critical for accuracy, per-request `crypto/rand` would cap
  measured throughput well below the wire speed. The `static/` directory is embedded
  into the binary via `//go:embed`, so the executable is self-contained and doesn't
  need the source tree on disk to serve the UI. The `/ws` endpoint is a WebSocket
  echo server (via `github.com/coder/websocket`) used by the browser for sub-millisecond
  latency measurement.
- `cmd/udpclient/main.go` — UDP CLI client with flags (`-server`, `-duration`, `-mode`,
  `-rate`).
- `static/` — index.html, styles.css, app.js. The browser runs three phases in
  sequence: ping (15 WebSocket round trips over one upgraded connection, first sample
  discarded) → download (6 parallel fetch streams for 10s with cachebusted URLs) →
  upload (4 parallel fetch-with-ReadableStream-body POSTs for 10s). Final download
  and upload numbers use the 90th percentile of steady-state throughput samples
  (first 15% and last 5% discarded) to filter TCP slow-start and tail buffering.
- UDP protocol: first byte is opcode — `'P'` probe/echo, `'S'` stream/count, `'Q'`
  query, `'X'` reset. Response to `'Q'` is `'R' + uint64 packets + uint64 bytes`.

## Verification

Manual end-to-end (no automated tests for the UI):

```bash
go run main.go -http-port 18080 -udp-port 18081 &
sleep 1
curl -s http://localhost:18080/api/info
curl -s http://localhost:18080/api/ping
go run ./cmd/udpclient -server 127.0.0.1:18081 -mode throughput -duration 5s
go run ./cmd/udpclient -server 127.0.0.1:18081 -mode latency -duration 3s
```

Then open `http://localhost:18080` in a browser and click Start. Visual/interactive
behavior must be checked in a real browser — type-checks and curl smoke tests do not
catch UI bugs.

On localhost expect: ping < 0.5 ms (WebSocket), download/upload in the tens of Gbps,
UDP throughput several Gbps with near-zero loss. Real LAN numbers will be much lower
and are bounded by the link, not the tool.

## Code style

- Follow existing patterns; the codebase is small enough to read in full.
- No comments unless the *why* is non-obvious (the random-buffer reuse is a good
  example of when a comment is warranted).
- Keep the frontend framework-free and build-step-free — that's an intentional choice.
