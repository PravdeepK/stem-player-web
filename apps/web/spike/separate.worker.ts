// Throwaway separation spike: runs htdemucs with onnxruntime-web off the main thread.
import { prepareModelInput, standaloneIspec, standaloneMask } from "demucs-web";
import type * as OrtNs from "onnxruntime-web";
import {
  SEGMENT_SAMPLES,
  STEM_NAMES,
  encodeWav,
  monoStats,
  paddedWindow,
  rms,
  segmentOffsets,
  triangleWeight,
} from "./dsp";
import type { EpChoice, FromWorker, ModelInfo, OrtBuild, RunOptions, StemOut, ToWorker } from "./protocol";

type Ort = typeof OrtNs;

/** timcsy/demucs-web-onnx, pinned to a commit so the size check below holds. */
const MODEL_URL =
  "https://huggingface.co/timcsy/demucs-web-onnx/resolve/92e33df61cfc9eb820272aaa62d2ef6dcf4d950d/htdemucs_embedded.onnx";
const MODEL_BYTES = 180534758;
const ORT_VERSION = "1.31.1";
const CACHE_NAME = "stems-spike-models-v1";

const ctx = self as unknown as {
  postMessage(message: FromWorker, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
  addEventListener(type: string, listener: (event: Event) => void): void;
};

let phase = "idle";
function post(message: FromWorker, transfer?: Transferable[]) {
  ctx.postMessage(message, transfer);
}
function setPhase(next: string) {
  phase = next;
  post({ type: "phase", phase: next });
}
function describe(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}${error.stack ? `\n${error.stack}` : ""}`;
  return String(error);
}

function heapNow(): number | null {
  const memory = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
  return memory ? memory.usedJSHeapSize : null;
}

ctx.addEventListener("error", (event) => {
  const e = event as ErrorEvent;
  post({ type: "error", phase, message: `Uncaught in worker: ${e.message} (${e.filename}:${e.lineno})` });
});
ctx.addEventListener("unhandledrejection", (event) => {
  post({ type: "error", phase, message: `Unhandled rejection in worker: ${describe((event as PromiseRejectionEvent).reason)}` });
});

post({
  type: "env",
  env: {
    hasGpu: typeof navigator !== "undefined" && "gpu" in navigator && !!(navigator as unknown as { gpu?: unknown }).gpu,
    crossOriginIsolated: typeof crossOriginIsolated !== "undefined" && crossOriginIsolated,
    hardwareConcurrency: typeof navigator !== "undefined" ? navigator.hardwareConcurrency ?? null : null,
    hasPerformanceMemory: heapNow() !== null,
  },
});

const ortCache = new Map<OrtBuild, Ort>();
async function loadOrt(build: OrtBuild): Promise<Ort> {
  const cached = ortCache.get(build);
  if (cached) return cached;
  const ort = (build === "native" ? await import("onnxruntime-web/webgpu") : await import("onnxruntime-web")) as Ort;
  // The .wasm comes from the CDN at the exact npm version, so the bundler
  // doesn't have to find and emit ORT's wasm files.
  ort.env.wasm.wasmPaths = `https://cdn.jsdelivr.net/npm/onnxruntime-web@${ORT_VERSION}/dist/`;
  ort.env.logLevel = "warning";
  ortCache.set(build, ort);
  return ort;
}

async function loadModelBytes(): Promise<{ bytes: Uint8Array; source: "network" | "cache"; ms: number; note: string }> {
  let cache: Cache | null = null;
  let note = "";
  try {
    cache = await caches.open(CACHE_NAME);
  } catch (error) {
    note = `Cache API unavailable: ${describe(error)}`;
  }
  if (cache) {
    setPhase("reading model from cache");
    const t0 = performance.now();
    const hit = await cache.match(MODEL_URL);
    if (hit) {
      const bytes = new Uint8Array(await hit.arrayBuffer());
      if (bytes.byteLength === MODEL_BYTES) {
        return { bytes, source: "cache", ms: performance.now() - t0, note: "read from Cache API" };
      }
      await cache.delete(MODEL_URL);
      note = `cached copy was ${bytes.byteLength} bytes, expected ${MODEL_BYTES}; deleted and refetched. `;
    }
  }

  setPhase("downloading model");
  const t0 = performance.now();
  const response = await fetch(MODEL_URL);
  if (!response.ok) throw new Error(`Model download failed: HTTP ${response.status} ${response.statusText}`);
  const total = Number(response.headers.get("content-length")) || MODEL_BYTES;
  let bytes = new Uint8Array(total);
  let loaded = 0;
  if (response.body) {
    const reader = response.body.getReader();
    let lastPost = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (loaded + value.byteLength > bytes.byteLength) {
        const bigger = new Uint8Array(Math.max(bytes.byteLength * 2, loaded + value.byteLength));
        bigger.set(bytes.subarray(0, loaded));
        bytes = bigger;
      }
      bytes.set(value, loaded);
      loaded += value.byteLength;
      const now = performance.now();
      if (now - lastPost > 100) {
        lastPost = now;
        post({ type: "download", loaded, total });
      }
    }
  } else {
    const all = new Uint8Array(await response.arrayBuffer());
    bytes = all;
    loaded = all.byteLength;
  }
  if (loaded !== bytes.byteLength) bytes = bytes.slice(0, loaded);
  post({ type: "download", loaded, total });
  const ms = performance.now() - t0;
  if (loaded !== MODEL_BYTES) throw new Error(`Model download was ${loaded} bytes, expected ${MODEL_BYTES}`);

  if (cache) {
    setPhase("saving model to cache");
    try {
      await cache.put(
        MODEL_URL,
        new Response(bytes, { headers: { "content-type": "application/octet-stream", "content-length": String(loaded) } }),
      );
      note += "downloaded, then saved to Cache API";
    } catch (error) {
      note += `downloaded, but saving to Cache API failed: ${describe(error)}`;
    }
  } else {
    note += " (downloaded, not cached)";
  }
  return { bytes, source: "network", ms, note };
}

/** Collects what ORT prints while it creates a session (it logs EP fallbacks and node placement there). */
function captureConsole<T>(messages: string[], run: () => Promise<T>): Promise<T> {
  const original = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  const wrap =
    (level: keyof typeof original) =>
    (...args: unknown[]) => {
      if (messages.length < 60) messages.push(`[${level}] ${args.map((a) => (typeof a === "string" ? a : describe(a))).join(" ").slice(0, 400)}`);
      original[level](...args);
    };
  console.log = wrap("log");
  console.info = wrap("info");
  console.warn = wrap("warn");
  console.error = wrap("error");
  return run().finally(() => Object.assign(console, original));
}

async function createSession(
  ort: Ort,
  bytes: Uint8Array,
  choice: EpChoice,
  lowMemory: boolean,
  messages: string[],
): Promise<{ session: OrtNs.InferenceSession; ep: string; note: string }> {
  const base: OrtNs.InferenceSession.SessionOptions = {
    graphOptimizationLevel: "basic",
    logSeverityLevel: 2,
    ...(lowMemory ? { enableCpuMemArena: false, enableMemPattern: false } : {}),
  };
  const create = (ep: "webgpu" | "wasm") =>
    captureConsole(messages, () => ort.InferenceSession.create(bytes, { ...base, executionProviders: [ep] }));

  if (choice === "wasm") {
    return { session: await create("wasm"), ep: "wasm", note: "WASM was forced by the EP picker" };
  }
  try {
    const session = await create("webgpu");
    return { session, ep: "webgpu", note: "session created with executionProviders ['webgpu'] and no error" };
  } catch (error) {
    if (choice === "webgpu") throw error;
    const note = `WebGPU session failed, fell back to WASM. ORT said: ${describe(error)}`;
    return { session: await create("wasm"), ep: "wasm", note };
  }
}

async function adapterInfo(ort: Ort): Promise<string> {
  try {
    const webgpu = ort.env.webgpu as unknown as { adapter?: { info?: Record<string, string> } };
    const info = webgpu.adapter?.info;
    if (!info) return "ORT exposed no adapter";
    return ["vendor", "architecture", "device", "description"].map((k) => `${k}=${info[k] ?? ""}`).join(", ");
  } catch (error) {
    return `couldn't read: ${describe(error)}`;
  }
}

// Every run starts from a fresh session, so each one measures model load
// (from the cache after the first) and session creation.
let current: { ort: Ort; session: OrtNs.InferenceSession; info: ModelInfo } | null = null;

async function prepare(options: RunOptions): Promise<{ ort: Ort; session: OrtNs.InferenceSession; info: ModelInfo }> {
  if (current) {
    await current.session.release().catch(() => undefined);
    current = null;
  }
  setPhase("loading onnxruntime-web");
  const ort = await loadOrt(options.ortBuild);
  const model = await loadModelBytes();
  setPhase("creating session");
  const messages: string[] = [];
  const t0 = performance.now();
  const { session, ep, note } = await createSession(ort, model.bytes, options.ep, options.lowMemory, messages);
  const createMs = performance.now() - t0;
  const info: ModelInfo = {
    url: MODEL_URL,
    source: model.source,
    sizeBytes: model.bytes.byteLength,
    downloadMs: model.ms,
    cacheNote: model.note,
    createMs,
    ep,
    epNote: note,
    wasmThreads: String(ort.env.wasm.numThreads),
    ortVersion: ort.env.versions?.web ?? ORT_VERSION,
    ortBuild: options.ortBuild,
    adapterInfo: ep === "webgpu" ? await adapterInfo(ort) : "n/a (wasm)",
    ortMessages: messages,
  };
  current = { ort, session, info };
  return current;
}

async function separate(left: Float32Array, right: Float32Array, options: RunOptions) {
  const { ort, session, info } = await prepare(options);
  post({ type: "model", info });

  setPhase("separating");
  const n = left.length;
  let peakHeap = heapNow();
  const t0 = performance.now();
  const { mean, std } = monoStats(left, right);
  const nl = new Float32Array(n);
  const nr = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    nl[i] = (left[i] - mean) / std;
    nr[i] = (right[i] - mean) / std;
  }
  const offsets = segmentOffsets(n);
  const weight = triangleWeight();
  const outs = STEM_NAMES.map(() => ({ left: new Float32Array(n), right: new Float32Array(n) }));
  const sumWeight = new Float32Array(n);
  // input L/R + normalised L/R + 4 stems x 2 + weight sum, plus the fixed weight.
  const persistentFloats = 2 * n + 2 * n + 8 * n + n + SEGMENT_SAMPLES;
  let peakSegmentFloats = 0;
  let inferenceMs = 0;

  for (let s = 0; s < offsets.length; s++) {
    const offset = offsets[s];
    const tPost0 = performance.now();
    const wl = paddedWindow(nl, offset);
    const wr = paddedWindow(nr, offset);
    const input = prepareModelInput(wl.window, wr.window);
    const feeds: Record<string, OrtNs.Tensor> = {};
    feeds[session.inputNames[0]] = new ort.Tensor("float32", input.waveform, [1, 2, SEGMENT_SAMPLES]);
    if (session.inputNames.length > 1) {
      feeds[session.inputNames[1]] = new ort.Tensor("float32", input.magSpec, [
        1,
        4,
        input.numBins,
        input.numFrames,
      ]);
    }
    const prepMs = performance.now() - tPost0;
    const tRun = performance.now();
    const results = await session.run(feeds);
    const runMs = performance.now() - tRun;
    inferenceMs += runMs;

    const tPost = performance.now();
    let time: Float32Array | null = null;
    let freq: Float32Array | null = null;
    for (const name of session.outputNames) {
      const tensor = results[name];
      if (tensor.dims.length === 4 && tensor.dims[2] === 2) time = tensor.data as Float32Array;
      else if (tensor.dims.length === 5 && tensor.dims[2] === 4) freq = tensor.data as Float32Array;
    }
    if (!time) throw new Error(`No time-domain output; outputs were ${session.outputNames.join(", ")}`);
    const specs = freq ? standaloneMask(freq) : null;
    let segFloats = 2 * SEGMENT_SAMPLES + input.waveform.length + input.magSpec.length + time.length + (freq?.length ?? 0);
    if (specs) segFloats += freq!.length;

    const { chunkLength, lead } = wl;
    for (let t = 0; t < STEM_NAMES.length; t++) {
      const fromFreq = specs ? standaloneIspec(specs[t], SEGMENT_SAMPLES) : null;
      const tl = t * 2 * SEGMENT_SAMPLES;
      const tr = tl + SEGMENT_SAMPLES;
      const out = outs[t];
      for (let i = 0; i < chunkLength; i++) {
        const src = lead + i;
        const w = weight[i];
        out.left[offset + i] += w * (time[tl + src] + (fromFreq ? fromFreq.left[src] : 0));
        out.right[offset + i] += w * (time[tr + src] + (fromFreq ? fromFreq.right[src] : 0));
      }
    }
    for (let i = 0; i < chunkLength; i++) sumWeight[offset + i] += weight[i];
    for (const tensor of Object.values(results)) tensor.dispose();
    for (const tensor of Object.values(feeds)) tensor.dispose();
    peakSegmentFloats = Math.max(peakSegmentFloats, segFloats + 2 * SEGMENT_SAMPLES);
    const h = heapNow();
    if (h !== null) peakHeap = Math.max(peakHeap ?? 0, h);
    post({ type: "segment", index: s + 1, total: offsets.length, runMs, postMs: prepMs + performance.now() - tPost });
  }

  for (const out of outs) {
    for (let i = 0; i < n; i++) {
      const w = sumWeight[i] || 1;
      out.left[i] = (out.left[i] / w) * std + mean;
      out.right[i] = (out.right[i] / w) * std + mean;
    }
  }
  const separationMs = performance.now() - t0;

  // Sanity check: the four stems should add back up to the mix.
  let mixSq = 0;
  let residualSq = 0;
  for (let i = 0; i < n; i++) {
    const sl = outs[0].left[i] + outs[1].left[i] + outs[2].left[i] + outs[3].left[i];
    const sr = outs[0].right[i] + outs[1].right[i] + outs[2].right[i] + outs[3].right[i];
    mixSq += left[i] * left[i] + right[i] * right[i];
    residualSq += (left[i] - sl) ** 2 + (right[i] - sr) ** 2;
  }
  const mixRms = Math.sqrt(mixSq / Math.max(1, 2 * n));
  const residualRms = Math.sqrt(residualSq / Math.max(1, 2 * n));

  setPhase("encoding WAVs");
  const stems: StemOut[] = outs.map((out, t) => ({
    name: STEM_NAMES[t],
    rms: (rms(out.left) + rms(out.right)) / 2,
    wav: new Blob([encodeWav(out.left, out.right)], { type: "audio/wav" }),
  }));
  post({
    type: "done",
    stems,
    separationMs,
    inferenceMs,
    float32PeakBytes: (persistentFloats + peakSegmentFloats) * 4,
    workerPeakHeap: peakHeap,
    mixRms,
    residualRms,
  });
  setPhase("idle");
}

async function clearCache() {
  try {
    const removed = await caches.delete(CACHE_NAME);
    if (current) {
      await current.session.release().catch(() => undefined);
      current = null;
    }
    post({ type: "cacheCleared", message: removed ? "Cached model deleted." : "Nothing was cached." });
  } catch (error) {
    post({ type: "cacheCleared", message: `Couldn't clear: ${describe(error)}` });
  }
}

ctx.onmessage = (event) => {
  const message = event.data;
  if (message.type === "clearCache") {
    void clearCache();
    return;
  }
  separate(message.left, message.right, message.options).catch((error) => {
    post({ type: "error", phase, message: describe(error) });
    setPhase("idle");
  });
};
