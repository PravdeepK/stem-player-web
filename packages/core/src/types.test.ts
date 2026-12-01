import { describe, expect, it } from "vitest";
import {
  HASH_PATTERN,
  JOB_ID_PATTERN,
  UPLOAD_CONTENT_TYPES,
  UPLOAD_EXTENSIONS,
  demoStemKey,
  feedbackPerIpKey,
  separationsPerIpKey,
  stemKey,
  uploadKey,
  type UploadExtension,
} from "./types";

describe("storage keys", () => {
  it("lays out uploads, stems and the demo song", () => {
    const hash = "0123456789abcdef0123456789abcdef";
    expect(uploadKey("job-1")).toBe("uploads/job-1");
    expect(stemKey(hash, "drums")).toBe(`stems/${hash}/drums.m4a`);
    expect(demoStemKey("vocals")).toBe("demo/vocals.m4a");
  });

  it("puts the date before the IP in the per-IP limit keys", () => {
    expect(feedbackPerIpKey("2026-11-12", "2001:db8::1")).toBe("limit:feedback:ip:2026-11-12:2001:db8::1");
    expect(separationsPerIpKey("2026-11-12", "1.1.1.1")).toBe("limit:separate:ip:2026-11-12:1.1.1.1");
  });

  it("only accepts a hash that can't escape its folder", () => {
    expect(HASH_PATTERN.test("0123456789abcdef0123456789abcdef")).toBe(true);
    expect(HASH_PATTERN.test("../../demo/0123456789abcdef01234")).toBe(false);
    expect(HASH_PATTERN.test("0123456789ABCDEF0123456789ABCDEF")).toBe(false);
    expect(HASH_PATTERN.test("0123456789abcdef0123456789abcdef0")).toBe(false);
  });

  it("only accepts a v4 UUID as a job id", () => {
    expect(JOB_ID_PATTERN.test(crypto.randomUUID())).toBe(true);
    expect(JOB_ID_PATTERN.test("uploads/other")).toBe(false);
  });
});

describe("upload types", () => {
  // What each engine's own table gives File.type for these extensions.
  const reported: Record<string, Record<UploadExtension, string>> = {
    chrome: { mp3: "audio/mpeg", wav: "audio/wav", flac: "audio/flac", m4a: "audio/x-m4a", mp4: "video/mp4" },
    firefox: { mp3: "audio/mpeg", wav: "audio/x-wav", flac: "audio/flac", m4a: "audio/mp4", mp4: "video/mp4" },
  };

  it.each(Object.entries(reported))("accepts what %s reports for every allowed extension", (_browser, types) => {
    for (const ext of UPLOAD_EXTENSIONS) expect(UPLOAD_CONTENT_TYPES).toContain(types[ext]);
  });

  it("lists each type once, in lowercase", () => {
    expect(new Set(UPLOAD_CONTENT_TYPES).size).toBe(UPLOAD_CONTENT_TYPES.length);
    for (const type of UPLOAD_CONTENT_TYPES) expect(type).toMatch(/^(audio|video)\/[a-z0-9.+-]+$/);
  });
});
