// Messages between the spike page and its worker.

export type EpChoice = "auto" | "webgpu" | "wasm";
/** "jsep": ORT's default bundle (JS WebGPU EP). "native": onnxruntime-web/webgpu (C++ WebGPU EP). */
export type OrtBuild = "jsep" | "native";

export interface RunOptions {
  ep: EpChoice;
  ortBuild: OrtBuild;
  lowMemory: boolean;
}

export type ToWorker =
  | { type: "run"; left: Float32Array; right: Float32Array; options: RunOptions }
  | { type: "clearCache" };

export interface WorkerEnv {
  hasGpu: boolean;
  crossOriginIsolated: boolean;
  hardwareConcurrency: number | null;
  hasPerformanceMemory: boolean;
}

export interface ModelInfo {
  url: string;
  source: "network" | "cache";
  sizeBytes: number;
  downloadMs: number;
  cacheNote: string;
  createMs: number;
  ep: string;
  epNote: string;
  wasmThreads: string;
  ortVersion: string;
  ortBuild: OrtBuild;
  adapterInfo: string;
  ortMessages: string[];
}

export interface StemOut {
  name: string;
  wav: Blob;
  rms: number;
}

export type FromWorker =
  | { type: "env"; env: WorkerEnv }
  | { type: "phase"; phase: string }
  | { type: "download"; loaded: number; total: number }
  | { type: "model"; info: ModelInfo }
  | { type: "segment"; index: number; total: number; runMs: number; postMs: number }
  | {
      type: "done";
      stems: StemOut[];
      separationMs: number;
      inferenceMs: number;
      float32PeakBytes: number;
      workerPeakHeap: number | null;
      mixRms: number;
      residualRms: number;
    }
  | { type: "cacheCleared"; message: string }
  | { type: "error"; phase: string; message: string };
