// THROWAWAY feasibility spike: can htdemucs separate stems in this browser?
// Not linked from anywhere and never meant to be merged.
import Head from "next/head";
import { useCallback, useEffect, useRef, useState, type ChangeEvent } from "react";
import { SAMPLE_RATE, resampleLinear } from "../spike/dsp";
import type { EpChoice, FromWorker, ModelInfo, OrtBuild, StemOut, ToWorker, WorkerEnv } from "../spike/protocol";

type LengthChoice = "30" | "300" | "all";
const RUN_KEY = "stems-spike-run";

interface MainEnv {
  userAgent: string;
  hasGpu: boolean;
  adapter: string;
  crossOriginIsolated: boolean;
  deviceMemory: string;
  hardwareConcurrency: string;
  performanceMemory: boolean;
}

interface Done {
  stems: (StemOut & { url: string })[];
  separationMs: number;
  inferenceMs: number;
  float32PeakBytes: number;
  workerPeakHeap: number | null;
  mixRms: number;
  residualRms: number;
}

interface Segment {
  index: number;
  total: number;
  runMs: number;
  postMs: number;
}

const mb = (bytes: number | null | undefined) => (bytes == null ? "n/a" : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
const sec = (ms: number | null | undefined) => (ms == null ? "n/a" : `${(ms / 1000).toFixed(2)} s`);

function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}${error.stack ? `\n${error.stack}` : ""}`;
  return String(error);
}

function heapNow(): number | null {
  const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return memory ? memory.usedJSHeapSize : null;
}

function saveRunMarker(value: Record<string, unknown> | null) {
  try {
    if (value) localStorage.setItem(RUN_KEY, JSON.stringify(value));
    else localStorage.removeItem(RUN_KEY);
  } catch {
    // Private mode or blocked storage: the reload warning just won't show.
  }
}

async function readMainEnv(): Promise<MainEnv> {
  const nav = navigator as Navigator & {
    gpu?: { requestAdapter(): Promise<{ info?: Record<string, string> } | null> };
    deviceMemory?: number;
  };
  let adapter = "navigator.gpu missing";
  if (nav.gpu) {
    try {
      const a = await nav.gpu.requestAdapter();
      if (!a) adapter = "requestAdapter() returned null";
      else if (!a.info) adapter = "adapter found, no .info";
      else {
        const info = a.info as unknown as Record<string, string>;
        adapter = ["vendor", "architecture", "device", "description"].map((k) => `${k}=${info[k] ?? ""}`).join(", ");
      }
    } catch (error) {
      adapter = `requestAdapter() threw: ${describe(error)}`;
    }
  }
  return {
    userAgent: navigator.userAgent,
    hasGpu: !!nav.gpu,
    adapter,
    crossOriginIsolated: typeof crossOriginIsolated !== "undefined" && crossOriginIsolated,
    deviceMemory: nav.deviceMemory != null ? `${nav.deviceMemory} GB` : "not exposed",
    hardwareConcurrency: navigator.hardwareConcurrency ? String(navigator.hardwareConcurrency) : "not exposed",
    performanceMemory: heapNow() !== null,
  };
}

/** Decode with Web Audio at 44.1 kHz stereo, then cut to the chosen length. */
async function decodeFile(file: File, length: LengthChoice): Promise<{ left: Float32Array; right: Float32Array; decodedRate: number; resampled: boolean; fileSeconds: number }> {
  const bytes = await file.arrayBuffer();
  const context = new OfflineAudioContext(2, 1, SAMPLE_RATE);
  const buffer = await context.decodeAudioData(bytes);
  const decodedRate = buffer.sampleRate;
  const maxFrames = length === "all" ? Infinity : Number(length) * decodedRate;
  const frames = Math.min(buffer.length, maxFrames);
  let left = buffer.getChannelData(0).slice(0, frames);
  let right = buffer.numberOfChannels > 1 ? buffer.getChannelData(1).slice(0, frames) : left.slice();
  const resampled = decodedRate !== SAMPLE_RATE;
  if (resampled) {
    left = resampleLinear(left, decodedRate, SAMPLE_RATE) as Float32Array<ArrayBuffer>;
    right = resampleLinear(right, decodedRate, SAMPLE_RATE) as Float32Array<ArrayBuffer>;
  }
  return { left, right, decodedRate, resampled, fileSeconds: buffer.duration };
}

export default function Spike() {
  const workerRef = useRef<Worker | null>(null);
  const [mainEnv, setMainEnv] = useState<MainEnv | null>(null);
  const [workerEnv, setWorkerEnv] = useState<WorkerEnv | null>(null);
  const [previousRun, setPreviousRun] = useState<string | null>(null);
  const [storage, setStorage] = useState<string>("");

  const [file, setFile] = useState<File | null>(null);
  const [length, setLength] = useState<LengthChoice>("30");
  const [ep, setEp] = useState<EpChoice>("auto");
  const [ortBuild, setOrtBuild] = useState<OrtBuild>("jsep");
  const [lowMemory, setLowMemory] = useState(false);

  const [running, setRunning] = useState(false);
  const [phase, setPhase] = useState("idle");
  const [download, setDownload] = useState<{ loaded: number; total: number } | null>(null);
  const [audioInfo, setAudioInfo] = useState<{ seconds: number; decodeMs: number; decodedRate: number; resampled: boolean; fileSeconds: number } | null>(null);
  const [model, setModel] = useState<ModelInfo | null>(null);
  const [segments, setSegments] = useState<Segment[]>([]);
  const [done, setDone] = useState<Done | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [mainPeakHeap, setMainPeakHeap] = useState<number | null>(null);
  const [jank, setJank] = useState<{ maxGap: number; longFrames: number } | null>(null);
  const [copyState, setCopyState] = useState("");

  const addError = useCallback((where: string, message: string) => {
    setErrors((list) => [...list, `[${where}] ${message}`]);
  }, []);

  // Animated bar driven by requestAnimationFrame, so main-thread jank shows.
  const barRef = useRef<HTMLDivElement | null>(null);
  const gapRef = useRef<HTMLSpanElement | null>(null);
  const jankRef = useRef({ tracking: false, maxGap: 0, longFrames: 0 });
  useEffect(() => {
    let frame = 0;
    let last = performance.now();
    let lastText = 0;
    let windowMax = 0;
    const tick = (now: number) => {
      const gap = now - last;
      last = now;
      windowMax = Math.max(windowMax, gap);
      const j = jankRef.current;
      if (j.tracking) {
        j.maxGap = Math.max(j.maxGap, gap);
        if (gap > 50) j.longFrames++;
      }
      if (barRef.current) barRef.current.style.transform = `translateX(${(Math.sin(now / 400) + 1) * 120}px)`;
      if (gapRef.current && now - lastText > 500) {
        gapRef.current.textContent = `${windowMax.toFixed(0)} ms`;
        windowMax = 0;
        lastText = now;
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, []);

  // Main-thread heap sampling while a run is going.
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => {
      const h = heapNow();
      if (h !== null) setMainPeakHeap((p) => Math.max(p ?? 0, h));
    }, 250);
    return () => clearInterval(id);
  }, [running]);

  const onWorkerMessage = useCallback(
    (event: MessageEvent<FromWorker>) => {
      const m = event.data;
      switch (m.type) {
        case "env":
          setWorkerEnv(m.env);
          break;
        case "phase":
          setPhase(m.phase);
          if (m.phase !== "idle") saveRunMarker({ startedAt: new Date().toISOString(), phase: m.phase });
          break;
        case "download":
          setDownload({ loaded: m.loaded, total: m.total });
          break;
        case "model":
          setModel(m.info);
          break;
        case "segment":
          setSegments((list) => [...list, m]);
          saveRunMarker({ startedAt: new Date().toISOString(), phase: `separating, finished chunk ${m.index}/${m.total}` });
          break;
        case "done":
          jankRef.current.tracking = false;
          setJank({ maxGap: jankRef.current.maxGap, longFrames: jankRef.current.longFrames });
          setDone({
            stems: m.stems.map((s) => ({ ...s, url: URL.createObjectURL(s.wav) })),
            separationMs: m.separationMs,
            inferenceMs: m.inferenceMs,
            float32PeakBytes: m.float32PeakBytes,
            workerPeakHeap: m.workerPeakHeap,
            mixRms: m.mixRms,
            residualRms: m.residualRms,
          });
          setRunning(false);
          saveRunMarker(null);
          break;
        case "cacheCleared":
          setCopyState(m.message);
          break;
        case "error":
          jankRef.current.tracking = false;
          addError(`worker, during "${m.phase}"`, m.message);
          setRunning(false);
          saveRunMarker(null);
          break;
      }
    },
    [addError],
  );

  useEffect(() => {
    const onError = (event: ErrorEvent) => addError("page", `${event.message} (${event.filename}:${event.lineno})`);
    const onRejection = (event: PromiseRejectionEvent) => addError("page, unhandled rejection", describe(event.reason));
    window.addEventListener("error", onError);
    window.addEventListener("unhandledrejection", onRejection);

    let worker: Worker | null = null;
    try {
      worker = new Worker(new URL("../spike/separate.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = onWorkerMessage;
      worker.onerror = (event) => {
        event.preventDefault();
        addError("worker", `${event.message || "worker error with no message (often a failed module load)"} (${event.filename ?? ""}:${event.lineno ?? ""})`);
        jankRef.current.tracking = false;
        setRunning(false);
      };
      worker.onmessageerror = () => addError("worker", "a message couldn't be deserialised");
      workerRef.current = worker;
    } catch (error) {
      queueMicrotask(() => addError("worker", `couldn't start: ${describe(error)}`));
    }

    let cancelled = false;
    (async () => {
      const env = await readMainEnv();
      if (cancelled) return;
      setMainEnv(env);
      try {
        const marker = localStorage.getItem(RUN_KEY);
        if (marker) {
          setPreviousRun(marker);
          localStorage.removeItem(RUN_KEY);
        }
      } catch {
        // ignore
      }
      try {
        const est = await navigator.storage?.estimate?.();
        if (est && !cancelled) setStorage(`usage ${mb(est.usage)} of quota ${mb(est.quota)}`);
      } catch (error) {
        if (!cancelled) setStorage(`estimate() failed: ${describe(error)}`);
      }
    })();

    return () => {
      cancelled = true;
      window.removeEventListener("error", onError);
      window.removeEventListener("unhandledrejection", onRejection);
      worker?.terminate();
      workerRef.current = null;
    };
  }, [addError, onWorkerMessage]);

  const run = useCallback(async () => {
    const worker = workerRef.current;
    if (!worker || !file) return;
    setRunning(true);
    setErrors([]);
    setDone((old) => {
      old?.stems.forEach((s) => URL.revokeObjectURL(s.url));
      return null;
    });
    setSegments([]);
    setDownload(null);
    setModel(null);
    setJank(null);
    setCopyState("");
    setMainPeakHeap(heapNow());
    setPhase("decoding audio");
    saveRunMarker({ startedAt: new Date().toISOString(), phase: "decoding audio" });
    try {
      const t0 = performance.now();
      const decoded = await decodeFile(file, length);
      const decodeMs = performance.now() - t0;
      setAudioInfo({
        seconds: decoded.left.length / SAMPLE_RATE,
        decodeMs,
        decodedRate: decoded.decodedRate,
        resampled: decoded.resampled,
        fileSeconds: decoded.fileSeconds,
      });
      jankRef.current = { tracking: true, maxGap: 0, longFrames: 0 };
      const message: ToWorker = { type: "run", left: decoded.left, right: decoded.right, options: { ep, ortBuild, lowMemory } };
      worker.postMessage(message, [decoded.left.buffer, decoded.right.buffer]);
    } catch (error) {
      addError("decoding audio", describe(error));
      setRunning(false);
      setPhase("idle");
      saveRunMarker(null);
    }
  }, [file, length, ep, ortBuild, lowMemory, addError]);

  const clearCache = useCallback(() => {
    const message: ToWorker = { type: "clearCache" };
    workerRef.current?.postMessage(message);
  }, []);

  const lastSegment = segments.at(-1);
  const audioSeconds = audioInfo?.seconds ?? null;
  const rtf = done && audioSeconds ? done.separationMs / 1000 / audioSeconds : null;

  const resultsText = [
    `Stems separation spike results (${new Date().toISOString()})`,
    `User agent: ${mainEnv?.userAgent ?? "?"}`,
    `navigator.gpu (page / worker): ${mainEnv?.hasGpu ?? "?"} / ${workerEnv?.hasGpu ?? "?"}`,
    `Adapter (page): ${mainEnv?.adapter ?? "?"}`,
    `crossOriginIsolated (page / worker): ${mainEnv?.crossOriginIsolated ?? "?"} / ${workerEnv?.crossOriginIsolated ?? "?"}`,
    `deviceMemory: ${mainEnv?.deviceMemory ?? "?"}, hardwareConcurrency: ${mainEnv?.hardwareConcurrency ?? "?"}`,
    `Options: EP=${ep}, ORT build=${ortBuild}, low-memory session=${lowMemory}, length=${length === "all" ? "whole file" : `first ${length} s`}`,
    `Audio length: ${audioSeconds != null ? `${audioSeconds.toFixed(2)} s` : "n/a"} (file ${audioInfo ? audioInfo.fileSeconds.toFixed(1) : "?"} s, decoded at ${audioInfo?.decodedRate ?? "?"} Hz${audioInfo?.resampled ? ", resampled to 44100" : ""}, decode ${sec(audioInfo?.decodeMs)})`,
    `Model: ${model?.url ?? "n/a"}`,
    `Model size: ${mb(model?.sizeBytes)}; source: ${model?.source ?? "n/a"}; ${model?.source === "cache" ? "cache read" : "download"} time: ${sec(model?.downloadMs)}; cache: ${model?.cacheNote ?? "n/a"}`,
    `Session create time: ${sec(model?.createMs)}`,
    `Execution provider: ${model?.ep ?? "n/a"} (${model?.epNote ?? ""})`,
    `ORT: onnxruntime-web ${model?.ortVersion ?? "?"} (${model?.ortBuild ?? ortBuild} build), wasm threads: ${model?.wasmThreads ?? "?"}`,
    `ORT adapter: ${model?.adapterInfo ?? "n/a"}`,
    `Separation time: ${sec(done?.separationMs)} (inference only ${sec(done?.inferenceMs)}), chunks: ${lastSegment ? lastSegment.total : "n/a"}`,
    `Realtime factor (separation time / audio length): ${rtf != null ? rtf.toFixed(3) : "n/a"}`,
    `Per-chunk inference ms: ${segments.map((s) => s.runMs.toFixed(0)).join(", ") || "n/a"}`,
    `Peak JS heap: page ${mb(mainPeakHeap)}, worker ${mb(done?.workerPeakHeap)}${mainEnv?.performanceMemory ? "" : " (performance.memory not available here)"}`,
    `Float32 buffers held at peak (worker estimate): ${mb(done?.float32PeakBytes)}; model bytes ${mb(model?.sizeBytes)} on top while the session is built`,
    `Main-thread jank during the run: max frame gap ${jank ? `${jank.maxGap.toFixed(0)} ms` : "n/a"}, frames over 50 ms: ${jank?.longFrames ?? "n/a"}`,
    `Stem RMS: ${done ? done.stems.map((s) => `${s.name}=${s.rms.toFixed(4)}`).join(", ") : "n/a"}`,
    `Mix RMS ${done ? done.mixRms.toFixed(4) : "n/a"}, residual RMS (mix minus sum of stems) ${done ? done.residualRms.toFixed(4) : "n/a"}`,
    `Storage: ${storage || "n/a"}`,
    `ORT messages during session create: ${model?.ortMessages.length ? `\n  ${model.ortMessages.join("\n  ")}` : "none"}`,
    `Errors: ${errors.length ? `\n${errors.join("\n")}` : "none"}`,
  ].join("\n");

  const copy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(resultsText);
      setCopyState("Copied.");
    } catch {
      const area = document.getElementById("spike-results") as HTMLTextAreaElement | null;
      area?.select();
      const ok = document.execCommand?.("copy");
      setCopyState(ok ? "Copied." : "Couldn't copy; select the text and copy it by hand.");
    }
  }, [resultsText]);

  const section = { margin: "20px 0", padding: 12, border: "1px solid #333", borderRadius: 8 } as const;

  return (
    <>
      <Head>
        <title>Separation spike</title>
        <meta name="robots" content="noindex" />
      </Head>
      <main style={{ maxWidth: 760, margin: "0 auto", padding: "16px", userSelect: "text", WebkitUserSelect: "text", fontSize: 14, lineHeight: 1.45, height: "auto" }}>
        <h1 style={{ fontSize: 20 }}>Separation spike (throwaway)</h1>
        <p>
          Runs htdemucs (4 stems) in this browser with onnxruntime-web, WebGPU first, WASM as fallback. The model is about
          172 MB and downloads once, then comes from the cache.
        </p>
        <p style={{ background: "#3a2a00", padding: 8, borderRadius: 6 }}>
          <strong>If the page reloads by itself during a run</strong>, the browser killed the tab for using too much memory
          (iOS does this with no error). The page will say so after the reload. Try a shorter length.
        </p>
        {previousRun && (
          <p style={{ background: "#4a1010", padding: 8, borderRadius: 6 }}>
            <strong>The last run didn&apos;t finish.</strong> The tab was probably killed (most likely out of memory). Last
            known step: <code>{previousRun}</code>
          </p>
        )}

        <section style={section}>
          <h2 style={{ fontSize: 16, marginTop: 0 }}>Environment</h2>
          <ul style={{ paddingLeft: 18, wordBreak: "break-word" }}>
            <li>User agent: {mainEnv?.userAgent ?? "…"}</li>
            <li>
              navigator.gpu: page {String(mainEnv?.hasGpu ?? "…")}, worker {String(workerEnv?.hasGpu ?? "…")}
            </li>
            <li>Adapter: {mainEnv?.adapter ?? "…"}</li>
            <li>
              crossOriginIsolated: {String(mainEnv?.crossOriginIsolated ?? "…")} (no COOP/COEP on purpose, so WASM runs
              single-threaded)
            </li>
            <li>deviceMemory: {mainEnv?.deviceMemory ?? "…"}</li>
            <li>hardwareConcurrency: {mainEnv?.hardwareConcurrency ?? "…"}</li>
            <li>performance.memory: {mainEnv ? (mainEnv.performanceMemory ? "yes" : "no") : "…"}</li>
            <li>Storage: {storage || "…"}</li>
          </ul>
        </section>

        <section style={section}>
          <h2 style={{ fontSize: 16, marginTop: 0 }}>Run</h2>
          <p>
            <input
              type="file"
              accept="audio/*,.mp3,.m4a,.wav"
              onChange={(e: ChangeEvent<HTMLInputElement>) => setFile(e.target.files?.[0] ?? null)}
              disabled={running}
            />
          </p>
          <p style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
            <label>
              Length{" "}
              <select value={length} onChange={(e) => setLength(e.target.value as LengthChoice)} disabled={running}>
                <option value="30">first 30 s</option>
                <option value="300">first 5 min</option>
                <option value="all">whole file</option>
              </select>
            </label>
            <label>
              EP{" "}
              <select value={ep} onChange={(e) => setEp(e.target.value as EpChoice)} disabled={running}>
                <option value="auto">WebGPU, fall back to WASM</option>
                <option value="webgpu">WebGPU only</option>
                <option value="wasm">WASM only</option>
              </select>
            </label>
            <label>
              ORT build{" "}
              <select value={ortBuild} onChange={(e) => setOrtBuild(e.target.value as OrtBuild)} disabled={running}>
                <option value="jsep">default (JSEP WebGPU)</option>
                <option value="native">onnxruntime-web/webgpu (native WebGPU EP)</option>
              </select>
            </label>
            <label>
              <input type="checkbox" checked={lowMemory} onChange={(e) => setLowMemory(e.target.checked)} disabled={running} /> low-memory
              session (no CPU arena / mem pattern)
            </label>
          </p>
          <p style={{ display: "flex", gap: 8 }}>
            <button className="primary" onClick={run} disabled={!file || running} data-testid="spike-run">
              {running ? "Running…" : "Separate"}
            </button>
            <button onClick={clearCache} disabled={running}>
              Clear cached model
            </button>
          </p>

          <div style={{ display: "flex", alignItems: "center", gap: 12, margin: "12px 0" }}>
            <div style={{ position: "relative", width: 260, height: 14, background: "#222", borderRadius: 7, overflow: "hidden" }}>
              <div ref={barRef} style={{ position: "absolute", width: 20, height: 14, background: "#6cf", borderRadius: 7 }} />
            </div>
            <span>
              frame gap (last 0.5 s): <span ref={gapRef}>…</span>
            </span>
          </div>
          <p style={{ fontSize: 12, opacity: 0.7, marginTop: 0 }}>
            The blue dot moves by requestAnimationFrame. If it stutters, the main thread is blocked.
          </p>

          <p data-testid="spike-phase">
            Step: <strong>{phase}</strong>
          </p>
          {download && (
            <p>
              Model download: {mb(download.loaded)} / {mb(download.total)}{" "}
              <progress value={download.loaded} max={download.total} style={{ width: "100%" }} />
            </p>
          )}
          {model && (
            <p>
              Model from <strong>{model.source}</strong> ({sec(model.downloadMs)}), session {sec(model.createMs)}, EP{" "}
              <strong data-testid="spike-ep">{model.ep}</strong>
            </p>
          )}
          {lastSegment && (
            <p>
              Chunk {lastSegment.index} / {lastSegment.total} (last: inference {lastSegment.runMs.toFixed(0)} ms, pre/post{" "}
              {lastSegment.postMs.toFixed(0)} ms){" "}
              <progress value={lastSegment.index} max={lastSegment.total} style={{ width: "100%" }} />
            </p>
          )}
        </section>

        {errors.length > 0 && (
          <section style={{ ...section, borderColor: "#a33" }}>
            <h2 style={{ fontSize: 16, marginTop: 0 }}>Errors</h2>
            <pre data-testid="spike-errors" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 12 }}>
              {errors.join("\n\n")}
            </pre>
          </section>
        )}

        {done && (
          <section style={section} data-testid="spike-stems">
            <h2 style={{ fontSize: 16, marginTop: 0 }}>Stems</h2>
            {done.stems.map((s) => (
              <div key={s.name} style={{ margin: "10px 0" }}>
                <div>
                  <strong>{s.name}</strong> (RMS {s.rms.toFixed(4)}) <a href={s.url} download={`${s.name}.wav`}>Save WAV</a>
                </div>
                <audio controls src={s.url} style={{ width: "100%" }} />
              </div>
            ))}
          </section>
        )}

        <section style={section}>
          <h2 style={{ fontSize: 16, marginTop: 0 }}>Results</h2>
          <p style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <button onClick={copy}>Copy results</button> <span>{copyState}</span>
          </p>
          <textarea
            id="spike-results"
            data-testid="spike-results"
            readOnly
            value={resultsText}
            style={{ width: "100%", height: 320, fontFamily: "ui-monospace, monospace", fontSize: 11, background: "#111", color: "#ddd" }}
          />
        </section>
      </main>
    </>
  );
}
