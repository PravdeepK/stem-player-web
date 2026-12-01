import { describe, expect, it } from "vitest";
import { encodeWav, monoStats, paddedWindow, resampleLinear, segmentOffsets, triangleWeight } from "./dsp";

describe("separation spike helpers", () => {
  it("splits like demucs: stride is 75% of the segment", () => {
    expect(segmentOffsets(10, 4, 0.25)).toEqual([0, 3, 6, 9]);
    expect(segmentOffsets(0, 4, 0.25)).toEqual([]);
  });

  it("builds demucs's triangle weight", () => {
    expect(Array.from(triangleWeight(6))).toEqual([1, 2, 3, 3, 2, 1]);
    expect(Array.from(triangleWeight(5))).toEqual([1, 2, 3, 2, 1]);
  });

  it("centres a short last chunk with real audio before it", () => {
    const channel = Float32Array.from([1, 2, 3, 4, 5, 6]);
    const { window, chunkLength, lead } = paddedWindow(channel, 4, 6);
    expect(chunkLength).toBe(2);
    expect(lead).toBe(2);
    expect(Array.from(window)).toEqual([3, 4, 5, 6, 0, 0]);
  });

  it("normalises by the mono mix", () => {
    const { mean, std } = monoStats(Float32Array.from([1, 3]), Float32Array.from([1, 3]));
    expect(mean).toBe(2);
    expect(std).toBeCloseTo(Math.SQRT2);
  });

  it("writes a stereo 16-bit WAV", () => {
    const wav = encodeWav(Float32Array.from([1, -1]), Float32Array.from([0, 0.5]), 44100);
    expect(wav.byteLength).toBe(44 + 8);
    const pcm = new Int16Array(wav, 44, 4);
    expect(Array.from(pcm)).toEqual([32767, 0, -32768, 16383]);
  });

  it("resamples to the right length", () => {
    expect(resampleLinear(new Float32Array(48000), 48000, 44100).length).toBe(44100);
  });
});
