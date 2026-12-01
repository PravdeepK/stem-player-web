// Throwaway separation spike: pure helpers, no DOM, so Vitest can run them.

/** htdemucs works at 44.1 kHz stereo. */
export const SAMPLE_RATE = 44100;
/** htdemucs's training segment: 7.8 s at 44.1 kHz, the length the ONNX graph is fixed to. */
export const SEGMENT_SAMPLES = 343980;
/** demucs's default overlap between segments (apply_model overlap=0.25). */
export const OVERLAP = 0.25;
export const STEM_NAMES = ["drums", "bass", "other", "vocals"] as const;
export type StemName = (typeof STEM_NAMES)[number];

/** Segment starts, the way demucs's apply_model splits a track: range(0, length, stride). */
export function segmentOffsets(length: number, segment = SEGMENT_SAMPLES, overlap = OVERLAP): number[] {
  const stride = Math.floor((1 - overlap) * segment);
  const offsets: number[] = [];
  for (let offset = 0; offset < length; offset += stride) offsets.push(offset);
  return offsets;
}

/**
 * demucs's overlap-add weight with transition_power 1: a triangle that rises
 * 1..segment/2, then falls back to 1.
 */
export function triangleWeight(segment = SEGMENT_SAMPLES): Float32Array {
  const weight = new Float32Array(segment);
  const half = Math.floor(segment / 2);
  for (let i = 0; i < half; i++) weight[i] = i + 1;
  for (let i = half; i < segment; i++) weight[i] = segment - i;
  return weight;
}

/**
 * Copy one segment out of a channel the way demucs's TensorChunk.padded does:
 * a short final chunk is centred in the window, with real audio before it
 * where there is some and zeros past the end. Returns the window and where
 * the chunk starts inside it.
 */
export function paddedWindow(
  channel: Float32Array,
  offset: number,
  segment = SEGMENT_SAMPLES,
): { window: Float32Array; chunkLength: number; lead: number } {
  const chunkLength = Math.min(segment, channel.length - offset);
  const lead = Math.floor((segment - chunkLength) / 2);
  const start = offset - lead;
  const window = new Float32Array(segment);
  const from = Math.max(0, start);
  const to = Math.min(channel.length, start + segment);
  window.set(channel.subarray(from, to), from - start);
  return { window, chunkLength, lead };
}

/** demucs.separate normalises the whole track by its mono mix before separating. */
export function monoStats(left: Float32Array, right: Float32Array): { mean: number; std: number } {
  const n = left.length;
  if (n === 0) return { mean: 0, std: 1 };
  let sum = 0;
  for (let i = 0; i < n; i++) sum += (left[i] + right[i]) / 2;
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = (left[i] + right[i]) / 2 - mean;
    sq += d * d;
  }
  // torch.std is the unbiased estimate.
  const std = Math.sqrt(sq / Math.max(1, n - 1));
  return { mean, std: std > 1e-8 ? std : 1 };
}

export function rms(data: Float32Array): number {
  if (data.length === 0) return 0;
  let sq = 0;
  for (let i = 0; i < data.length; i++) sq += data[i] * data[i];
  return Math.sqrt(sq / data.length);
}

/** 16-bit PCM stereo WAV. */
export function encodeWav(left: Float32Array, right: Float32Array, sampleRate = SAMPLE_RATE): ArrayBuffer {
  const frames = Math.min(left.length, right.length);
  const dataBytes = frames * 4;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const text = (at: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(at + i, s.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 2, true); // stereo
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, dataBytes, true);
  const pcm = new Int16Array(buffer, 44, frames * 2);
  for (let i = 0; i < frames; i++) {
    const l = Math.max(-1, Math.min(1, left[i]));
    const r = Math.max(-1, Math.min(1, right[i]));
    pcm[i * 2] = l < 0 ? l * 0x8000 : l * 0x7fff;
    pcm[i * 2 + 1] = r < 0 ? r * 0x8000 : r * 0x7fff;
  }
  return buffer;
}

/** Linear-interpolation resample, only used if the browser decodes at another rate. */
export function resampleLinear(data: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate) return data;
  const outLength = Math.round((data.length * toRate) / fromRate);
  const out = new Float32Array(outLength);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, data.length - 1);
    const t = pos - i0;
    out[i] = data[i0] * (1 - t) + data[i1] * t;
  }
  return out;
}
