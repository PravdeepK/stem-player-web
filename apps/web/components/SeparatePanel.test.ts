import { MAX_UPLOAD_BYTES } from "@stem-player-web/core";
import { describe, expect, it } from "vitest";
import { fmtDur, startProblem, timing } from "./SeparatePanel";

const song = { name: "Song.mp3", type: "audio/mpeg", size: 5_000_000 };

describe("startProblem", () => {
  it("lets a song through when there's a site key", () => {
    expect(startProblem(song, "1x00000000000000000000AA")).toBeNull();
  });

  it("says a deploy with no site key can't make stems", () => {
    expect(startProblem(song, undefined)).toBe("Making stems isn't set up on this deploy.");
    expect(startProblem(song, "")).toBe("Making stems isn't set up on this deploy.");
  });

  it("names a wrong file before a missing key", () => {
    expect(startProblem({ name: "notes.txt", type: "text/plain", size: 10 }, undefined)).toBe(
      "That file type isn't supported. Use mp3, wav, flac, m4a or mp4.",
    );
    expect(startProblem({ ...song, size: MAX_UPLOAD_BYTES + 1 }, undefined)).toBe(`Songs can be up to ${MAX_UPLOAD_BYTES / 1_000_000} MB.`);
  });
});

describe("timing", () => {
  it("estimates only once there's progress to go on", () => {
    expect(timing(1, 0.5)).toBe("1s elapsed · estimating…");
    expect(timing(10, 0.02)).toBe("10s elapsed · estimating…");
    expect(timing(10, 0.5)).toBe("10s elapsed · ~10s left");
  });

  it("rounds a long wait to five seconds", () => {
    expect(timing(20, 0.2)).toBe("20s elapsed · ~1:20 left");
    expect(timing(13, 0.3)).toBe("13s elapsed · ~30s left");
  });

  it("formats minutes like the desktop", () => {
    expect(fmtDur(59.4)).toBe("59s");
    expect(fmtDur(65)).toBe("1:05");
    expect(fmtDur(-3)).toBe("0s");
  });
});
