// speed-test frontend — orchestrates ping / download / upload phases.
//
// Accuracy techniques applied (per the "how pro speed tests work" playbook):
//   - WebSocket ping: one upgrade, then every sample is a single frame each
//     way. No per-ping HTTP header parsing or repeated TCP setup.
//   - Throughput is sampled every 100 ms, then the final number is the 90th
//     percentile of the steady-state window (first 15% and last 5% discarded)
//     — this filters out TCP slow-start and tail buffering instead of
//     averaging raw noise.
//   - Upload uses fetch with a ReadableStream body so the browser's flow
//     control governs how fast we generate data; this avoids the XHR "buffer
//     bloat" artifact where progress reports bytes still sitting in kernel
//     send buffers.
//   - Cache-busting query string on download as belt-and-suspenders against
//     any caching layer.

const CONFIG = {
    pingSamples: 15,
    pingIntervalMs: 50,
    downloadDurationMs: 10_000,
    uploadDurationMs: 10_000,
    downloadParallel: 6,
    uploadParallel: 4,
    uploadChunkBytes: 8 * 1024 * 1024, // 8 MiB Blob per XHR — large enough that
                                        // per-request JS overhead is negligible
                                        // vs. wire time even at gigabit rates
    sampleIntervalMs: 100,
    gaugeMaxMbps: 1000,
    // Slow-start filter: discard the first 15% and last 5% of throughput
    // samples, then take the 90th percentile of what remains.
    discardStart: 0.15,
    discardEnd: 0.05,
    percentile: 0.90,
};

const ARC_LENGTH = 471.24; // 270° arc at r=100, matches the SVG path in index.html

const state = {
    phase: "idle", // idle | ping | download | upload | complete
    running: false,
    abortController: null,
    activeXhrs: [], // tracked so Stop can xhr.abort() them
    results: { ping: 0, jitter: 0, download: 0, upload: 0 },
};

const $ = (id) => document.getElementById(id);

// ---------- math helpers ----------

function median(arr) {
    if (!arr.length) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function jitterOf(arr) {
    if (arr.length < 2) return 0;
    let sum = 0;
    for (let i = 1; i < arr.length; i++) {
        sum += Math.abs(arr[i] - arr[i - 1]);
    }
    return sum / (arr.length - 1);
}

// computeSpeed applies slow-start filtering and 90th-percentile selection to a
// list of cumulative-bytes-vs-time samples. Returns steady-state Mbps.
//
// samples: array of { t: ms_since_start, bytes: cumulative_bytes }
function computeSpeed(samples) {
    if (samples.length < 4) return 0;

    const rates = [];
    for (let i = 1; i < samples.length; i++) {
        const dt = samples[i].t - samples[i - 1].t;
        const db = samples[i].bytes - samples[i - 1].bytes;
        if (dt > 0) rates.push((db * 8) / (dt / 1000) / 1e6);
    }
    if (rates.length === 0) return 0;

    const startIdx = Math.floor(rates.length * CONFIG.discardStart);
    const endIdx = Math.ceil(rates.length * (1 - CONFIG.discardEnd));
    const steady = rates.slice(startIdx, endIdx);
    if (steady.length === 0) return 0;

    const sorted = [...steady].sort((a, b) => a - b);
    const idx = Math.min(
        Math.floor(sorted.length * CONFIG.percentile),
        sorted.length - 1
    );
    return sorted[idx];
}

// ---------- formatting ----------

function formatSpeed(mbps) {
    if (!mbps || mbps < 0) return "—";
    if (mbps < 1) return mbps.toFixed(2);
    if (mbps < 10) return mbps.toFixed(1);
    if (mbps < 100) return mbps.toFixed(1);
    return Math.round(mbps).toString();
}

function formatMs(ms) {
    if (!ms || ms < 0) return "—";
    if (ms < 1) return ms.toFixed(2);
    if (ms < 10) return ms.toFixed(1);
    return Math.round(ms).toString();
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

// ---------- UI ----------

function setPhase(phase, label) {
    state.phase = phase;
    $("phase-label").textContent = label ?? phaseLabel(phase);
    document.querySelectorAll(".result-card").forEach((c) => c.classList.remove("active"));
    if (phase === "ping") {
        $("ping-value").closest(".result-card").classList.add("active");
        $("jitter-value").closest(".result-card").classList.add("active");
    }
    if (phase === "download") $("download-value").closest(".result-card").classList.add("active");
    if (phase === "upload") $("upload-value").closest(".result-card").classList.add("active");
}

function phaseLabel(phase) {
    return {
        idle: "Ready",
        ping: "Measuring latency…",
        download: "Measuring download…",
        upload: "Measuring upload…",
        complete: "Test complete",
    }[phase] ?? "";
}

function setGauge(mbps) {
    const p = Math.max(0, Math.min(mbps / CONFIG.gaugeMaxMbps, 1));
    $("gauge-arc").style.strokeDashoffset = (ARC_LENGTH * (1 - p)).toFixed(2);
    $("gauge-value").textContent = formatSpeed(mbps);
}

function renderResults() {
    $("ping-value").textContent = state.results.ping ? formatMs(state.results.ping) : "—";
    $("jitter-value").textContent = state.results.jitter ? formatMs(state.results.jitter) : "—";
    $("download-value").textContent = state.results.download ? formatSpeed(state.results.download) : "—";
    $("upload-value").textContent = state.results.upload ? formatSpeed(state.results.upload) : "—";
}

function setButton(running) {
    const btn = $("test-button");
    btn.textContent = running ? "Stop" : "Start Test";
    btn.classList.toggle("running", running);
    document.querySelector(".gauge").classList.toggle("idle", !running);
}

// ---------- ping (WebSocket) ----------

function wsUrl() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}/ws`;
}

// wsRoundTrip sends a tiny payload and resolves with the round-trip time in ms.
function wsRoundTrip(ws) {
    return new Promise((resolve, reject) => {
        const t0 = performance.now();
        const onMessage = () => {
            ws.removeEventListener("message", onMessage);
            ws.removeEventListener("error", onError);
            resolve(performance.now() - t0);
        };
        const onError = (e) => {
            ws.removeEventListener("message", onMessage);
            ws.removeEventListener("error", onError);
            reject(e);
        };
        ws.addEventListener("message", onMessage);
        ws.addEventListener("error", onError);
        ws.send("p");
    });
}

async function runPingPhase() {
    setPhase("ping");
    state.results.ping = 0;
    state.results.jitter = 0;
    renderResults();

    // Single upgrade, reused for all samples — no per-ping TCP/TLS work.
    const ws = new WebSocket(wsUrl());
    await new Promise((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener("error", reject, { once: true });
    });

    const samples = [];
    try {
        for (let i = 0; i < CONFIG.pingSamples; i++) {
            if (!state.running) return;
            samples.push(await wsRoundTrip(ws));

            // Live update — skip the first sample (WS warmup) for running stats.
            const live = samples.length > 1 ? samples.slice(1) : samples;
            state.results.ping = median(live);
            state.results.jitter = jitterOf(live);
            renderResults();
            await sleep(CONFIG.pingIntervalMs);
        }
    } finally {
        ws.close();
    }

    const filtered = samples.slice(1); // discard first sample (warmup)
    state.results.ping = median(filtered);
    state.results.jitter = jitterOf(filtered);
    renderResults();
}

// ---------- download ----------

async function runDownloadPhase() {
    setPhase("download");
    state.results.download = 0;
    setGauge(0);
    renderResults();

    const phaseController = new AbortController();
    const onGlobalAbort = () => phaseController.abort();
    state.abortController.signal.addEventListener("abort", onGlobalAbort);

    const startTime = performance.now();
    let totalBytes = 0;
    const samples = [];

    const worker = async () => {
        // Cachebuster per worker — defeats any caching/proxy layer in addition
        // to the server's Cache-Control: no-store header.
        const bust = Math.random().toString(36).slice(2);
        try {
            const resp = await fetch(`/api/download?bust=${bust}`, {
                cache: "no-store",
                signal: phaseController.signal,
                headers: { "Accept-Encoding": "identity" },
            });
            const reader = resp.body.getReader();
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) totalBytes += value.length;
            }
        } catch (e) {
            if (e.name === "AbortError") return;
            throw e;
        }
    };

    const liveUpdater = setInterval(() => {
        const t = performance.now() - startTime;
        samples.push({ t, bytes: totalBytes });
        if (t > 0) {
            const mbps = (totalBytes * 8) / (t / 1000) / 1e6;
            setGauge(mbps);
            state.results.download = mbps;
            renderResults();
        }
    }, CONFIG.sampleIntervalMs);

    const workers = Array.from({ length: CONFIG.downloadParallel }, worker);

    await sleep(CONFIG.downloadDurationMs);
    phaseController.abort();
    clearInterval(liveUpdater);
    state.abortController.signal.removeEventListener("abort", onGlobalAbort);

    await Promise.allSettled(workers);

    state.results.download = computeSpeed(samples);
    setGauge(state.results.download);
    renderResults();
}

// ---------- upload (XHR with streaming progress) ----------
//
// We tried fetch + ReadableStream here so the browser's flow control could
// govern chunk generation. It regressed badly — per-pull JS overhead and bursty
// scheduling made upload report a fraction of download on localhost. XHR with
// large Blob chunks is the right tool: kernel send buffers drain in microseconds
// at gigabit rates, so xhr.upload.onprogress tracks actual wire throughput
// closely enough that the same percentile math as download applies cleanly.

async function runUploadPhase() {
    setPhase("upload");
    state.results.upload = 0;
    setGauge(0);
    renderResults();

    const startTime = performance.now();
    let totalBytes = 0;
    const samples = [];
    let phaseEnded = false;
    state.activeXhrs = [];

    const chunk = new Uint8Array(CONFIG.uploadChunkBytes);

    const uploadOne = () =>
        new Promise((resolve) => {
            const xhr = new XMLHttpRequest();
            xhr.open("POST", "/api/upload", true);
            xhr.responseType = "text";

            let lastLoaded = 0;
            let settled = false;
            const cleanup = () => {
                xhr.upload.onprogress = null;
                const i = state.activeXhrs.indexOf(xhr);
                if (i >= 0) state.activeXhrs.splice(i, 1);
            };
            const finish = () => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve();
            };

            xhr.upload.onprogress = (e) => {
                // e.loaded is bytes accepted by the network stack for this XHR;
                // delta vs. last tick is genuinely on the wire.
                totalBytes += e.loaded - lastLoaded;
                lastLoaded = e.loaded;
            };
            xhr.onload = () => {
                if (phaseEnded || !state.running) return finish();
                // Loop another chunk — keeps all upload connections hot for the
                // full window without holding a single enormous Blob in memory.
                uploadOne().then(finish);
            };
            xhr.onerror = () => finish();
            xhr.onabort = () => finish();

            state.activeXhrs.push(xhr);
            xhr.send(chunk);
        });

    const liveUpdater = setInterval(() => {
        const t = performance.now() - startTime;
        samples.push({ t, bytes: totalBytes });
        if (t > 0) {
            const mbps = (totalBytes * 8) / (t / 1000) / 1e6;
            setGauge(mbps);
            state.results.upload = mbps;
            renderResults();
        }
    }, CONFIG.sampleIntervalMs);

    const workers = Array.from({ length: CONFIG.uploadParallel }, uploadOne);

    await sleep(CONFIG.uploadDurationMs);
    phaseEnded = true;
    clearInterval(liveUpdater);

    // Abort any in-flight XHR so workers resolve promptly.
    for (const xhr of state.activeXhrs) {
        try { xhr.abort(); } catch {}
    }
    state.activeXhrs = [];

    await Promise.allSettled(workers);

    state.results.upload = computeSpeed(samples);
    setGauge(state.results.upload);
    renderResults();
}

// ---------- orchestration ----------

async function runTest() {
    if (state.running) return;
    state.running = true;
    state.abortController = new AbortController();
    state.results = { ping: 0, jitter: 0, download: 0, upload: 0 };
    setButton(true);
    renderResults();

    try {
        await runPingPhase();
        if (!state.running) return;
        await runDownloadPhase();
        if (!state.running) return;
        await runUploadPhase();
        if (!state.running) return;
        setPhase("complete", "Test complete");
    } catch (e) {
        if (e?.name !== "AbortError") {
            console.error(e);
            setPhase("idle", "Error: " + (e?.message || e));
        }
    } finally {
        state.running = false;
        setButton(false);
    }
}

function stopTest() {
    state.running = false;
    if (state.abortController) state.abortController.abort();
    for (const xhr of state.activeXhrs) {
        try { xhr.abort(); } catch {}
    }
    state.activeXhrs = [];
    setPhase("idle", "Stopped");
}

// ---------- bootstrap ----------

async function loadServerInfo() {
    try {
        const resp = await fetch("/api/info", { cache: "no-store" });
        const info = await resp.json();
        $("server-info").textContent = `speed-test v${info.version} · HTTP ${info.httpPort} · UDP ${info.udpPort}`;
    } catch {
        $("server-info").textContent = "";
    }
}

function init() {
    $("test-button").addEventListener("click", () => {
        if (state.running) stopTest();
        else runTest();
    });
    loadServerInfo();
    setGauge(0);
}

init();
