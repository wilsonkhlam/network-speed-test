// speed-test frontend — orchestrates ping / download / upload phases and
// updates the gauge + result cards live. Designed to be dependency-free.

const CONFIG = {
    pingSamples: 15,
    downloadDurationMs: 10_000,
    uploadDurationMs: 10_000,
    downloadParallel: 6,
    uploadParallel: 4,
    uploadChunkBytes: 8 * 1024 * 1024, // 8 MiB per POST
    gaugeMaxMbps: 1000,
    liveUpdateIntervalMs: 100,
};

const ARC_LENGTH = 471.24; // 270° arc at r=100, matches the SVG path in index.html

const state = {
    phase: "idle", // idle | ping | download | upload | complete
    running: false,
    abortController: null,
    activeXhrs: [],
    results: { ping: 0, jitter: 0, download: 0, upload: 0 },
};

const $ = (id) => document.getElementById(id);

// ---------- helpers ----------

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
    if (phase === "ping") $("ping-value").closest(".result-card").classList.add("active");
    if (phase === "ping") $("jitter-value").closest(".result-card").classList.add("active");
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

// ---------- test phases ----------

async function runPingPhase() {
    setPhase("ping");
    state.results.ping = 0;
    state.results.jitter = 0;
    renderResults();

    const samples = [];
    for (let i = 0; i < CONFIG.pingSamples; i++) {
        if (!state.running) return;
        const t0 = performance.now();
        try {
            await fetch("/api/ping?t=" + i, {
                cache: "no-store",
                signal: state.abortController.signal,
            });
        } catch (e) {
            if (e.name === "AbortError") return;
            throw e;
        }
        samples.push(performance.now() - t0);

        // Live ping display: skip the first sample (TCP warmup) for the running median.
        const live = samples.length > 1 ? samples.slice(1) : samples;
        state.results.ping = median(live);
        state.results.jitter = jitterOf(live);
        renderResults();
    }

    // Discard the first sample (TCP handshake / warmup) for the final number.
    const filtered = samples.slice(1);
    state.results.ping = median(filtered);
    state.results.jitter = jitterOf(filtered);
    renderResults();
}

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

    const worker = async () => {
        try {
            const resp = await fetch("/api/download", {
                cache: "no-store",
                signal: phaseController.signal,
                headers: { "Accept-Encoding": "identity" },
            });
            const reader = resp.body.getReader();
            // Read until the controller aborts us (handled as AbortError below).
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) totalBytes += value.length;
            }
        } catch (e) {
            if (e.name === "AbortError") return; // expected when the timed window ends
            throw e;
        }
    };

    const liveUpdater = setInterval(() => {
        const elapsed = (performance.now() - startTime) / 1000;
        if (elapsed > 0) {
            const mbps = (totalBytes * 8) / elapsed / 1e6;
            setGauge(mbps);
            state.results.download = mbps;
            renderResults();
        }
    }, CONFIG.liveUpdateIntervalMs);

    const workers = Array.from({ length: CONFIG.downloadParallel }, worker);

    // Let the download run for the configured window, then stop.
    await sleep(CONFIG.downloadDurationMs);
    phaseController.abort();
    clearInterval(liveUpdater);
    state.abortController.signal.removeEventListener("abort", onGlobalAbort);

    await Promise.allSettled(workers);

    const elapsed = (performance.now() - startTime) / 1000;
    state.results.download = elapsed > 0 ? (totalBytes * 8) / elapsed / 1e6 : 0;
    setGauge(state.results.download);
    renderResults();
}

async function runUploadPhase() {
    setPhase("upload");
    state.results.upload = 0;
    setGauge(0);
    renderResults();

    const startTime = performance.now();
    let totalBytes = 0;
    let phaseEnded = false;

    const chunk = new Uint8Array(CONFIG.uploadChunkBytes);
    // Leave it zeroed — server reads to discard, content doesn't matter.

    const phaseEnded_ = () => phaseEnded || !state.running || performance.now() - startTime >= CONFIG.uploadDurationMs;

    const uploadOne = () => {
        if (phaseEnded_()) return Promise.resolve();
        return new Promise((resolve) => {
            const xhr = new XMLHttpRequest();
            xhr.open("POST", "/api/upload", true);
            let lastLoaded = 0;
            state.activeXhrs.push(xhr);

            xhr.upload.onprogress = (e) => {
                totalBytes += e.loaded - lastLoaded;
                lastLoaded = e.loaded;
            };
            const cleanup = () => {
                state.activeXhrs = state.activeXhrs.filter((x) => x !== xhr);
            };
            xhr.onload = () => {
                cleanup();
                if (!phaseEnded_()) uploadOne().then(resolve);
                else resolve();
            };
            xhr.onerror = () => { cleanup(); resolve(); };
            xhr.onabort = () => { cleanup(); resolve(); };
            xhr.send(chunk);
        });
    };

    const liveUpdater = setInterval(() => {
        const elapsed = (performance.now() - startTime) / 1000;
        if (elapsed > 0) {
            const mbps = (totalBytes * 8) / elapsed / 1e6;
            setGauge(mbps);
            state.results.upload = mbps;
            renderResults();
        }
    }, CONFIG.liveUpdateIntervalMs);

    const workers = Array.from({ length: CONFIG.uploadParallel }, uploadOne);

    await sleep(CONFIG.uploadDurationMs);
    phaseEnded = true;
    clearInterval(liveUpdater);

    await Promise.all(workers);

    const elapsed = (performance.now() - startTime) / 1000;
    state.results.upload = elapsed > 0 ? (totalBytes * 8) / elapsed / 1e6 : 0;
    setGauge(state.results.upload);
    renderResults();
}

// ---------- orchestration ----------

async function runTest() {
    if (state.running) return;
    state.running = true;
    state.abortController = new AbortController();
    state.activeXhrs = [];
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
    state.activeXhrs.forEach((xhr) => {
        try { xhr.abort(); } catch {}
    });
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
