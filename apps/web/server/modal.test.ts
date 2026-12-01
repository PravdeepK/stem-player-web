import { HASH_PATTERN, STEM_NAMES, stemKey, type JobStatus } from "@stem-player-web/core";
import { describe, expect, test, vi } from "vitest";
import { SeparatorError, SeparatorTimeout, mockHash, mockJobView, modalSeparator, parseSeparateResponse, separatorFromEnv } from "./modal";

const HASH = "0123456789abcdef0123456789abcdef";
const STEMS = Object.fromEntries(STEM_NAMES.map((name) => [name, stemKey(HASH, name)]));
const REQUEST = { jobId: "3b241101-e2bb-4255-8caf-4136c566a962", uploadKey: "uploads/3b241101-e2bb-4255-8caf-4136c566a962", model: "htdemucs" as const };

describe("parseSeparateResponse", () => {
  test("takes the three shapes the worker sends", () => {
    expect(parseSeparateResponse({ ok: true, hash: HASH, cached: false })).toEqual({ ok: true, hash: HASH, cached: false });
    expect(parseSeparateResponse({ ok: true, hash: HASH, cached: true, stems: STEMS })).toEqual({ ok: true, hash: HASH, cached: true, stems: STEMS });
    expect(parseSeparateResponse({ ok: false, code: "too_long", message: "over 10 minutes" })).toEqual({ ok: false, code: "too_long", message: "over 10 minutes" });
  });

  test("refuses cached stems that sit under another hash", () => {
    const elsewhere = { ...STEMS, vocals: stemKey("f".repeat(32), "vocals") };
    expect(parseSeparateResponse({ ok: true, hash: HASH, cached: true, stems: elsewhere })).toBeNull();
  });

  test("refuses a bad hash, an unknown error code or no body", () => {
    expect(parseSeparateResponse({ ok: true, hash: "../../x", cached: false })).toBeNull();
    expect(parseSeparateResponse({ ok: false, code: "nope", message: "" })).toBeNull();
    expect(parseSeparateResponse(null)).toBeNull();
  });
});

describe("modalSeparator", () => {
  test("posts the request with the token and reads the reply", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: true, hash: HASH, cached: false }));
    const separator = modalSeparator({ url: "https://worker.test/separate", token: "s3cret", proxyKey: "wk-1", proxySecret: "ws-1", fetch });
    await expect(separator.start(REQUEST)).resolves.toEqual({ ok: true, hash: HASH, cached: false });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://worker.test/separate");
    expect(init.headers).toEqual({ "Modal-Key": "wk-1", "Modal-Secret": "ws-1", "X-Separator-Token": "s3cret", "Content-Type": "application/json" });
    expect(JSON.parse(init.body as string)).toEqual(REQUEST);
  });

  test("passes on a refusal sent with a 200", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: false, code: "too_long", message: "over 10 minutes" }));
    await expect(modalSeparator({ url: "https://worker.test", token: "t", proxyKey: "wk-1", proxySecret: "ws-1", fetch }).start(REQUEST)).resolves.toMatchObject({ ok: false, code: "too_long" });
  });

  // The worker's error replies carry a SeparateResponse-shaped body with these statuses.
  test.each([
    [401, "internal", "unauthorized"],
    [400, "internal", "bad request"],
    [503, "internal", "separation is paused"],
    [500, "write", "R2 is down"],
  ] as const)("throws on a %i, keeping its status and the body's code", async (status, code, message) => {
    const fetch = vi.fn(async () => Response.json({ ok: false, code, message }, { status }));
    const err = await modalSeparator({ url: "https://worker.test", token: "t", proxyKey: "wk-1", proxySecret: "ws-1", fetch }).start(REQUEST).catch((e) => e);
    expect(err).toBeInstanceOf(SeparatorError);
    expect(err).toMatchObject({ status, code });
  });

  test("a non-200 with an unknown code fails as internal", async () => {
    const fetch = vi.fn(async () => Response.json({ ok: false, code: "nope", message: "" }, { status: 500 }));
    await expect(modalSeparator({ url: "https://worker.test", token: "t", proxyKey: "wk-1", proxySecret: "ws-1", fetch }).start(REQUEST)).rejects.toMatchObject({ status: 500, code: "internal" });
  });

  test("tells a timeout apart from a failure", async () => {
    const slow = vi.fn(async () => {
      throw new DOMException("timed out", "TimeoutError");
    });
    await expect(modalSeparator({ url: "https://worker.test", token: "t", proxyKey: "wk-1", proxySecret: "ws-1", fetch: slow }).start(REQUEST)).rejects.toThrow(SeparatorTimeout);
  });

  test("a deadline that cuts off the reply body is a timeout too", async () => {
    const cutOff = vi.fn(async () => {
      const body = new ReadableStream({
        start(controller) {
          controller.error(new DOMException("timed out", "TimeoutError"));
        },
      });
      return new Response(body, { status: 200 });
    });
    await expect(modalSeparator({ url: "https://worker.test", token: "t", proxyKey: "wk-1", proxySecret: "ws-1", fetch: cutOff }).start(REQUEST)).rejects.toThrow(SeparatorTimeout);
  });

  test("throws when the worker is down or answers nonsense", async () => {
    const down = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(modalSeparator({ url: "https://worker.test", token: "t", proxyKey: "wk-1", proxySecret: "ws-1", fetch: down }).start(REQUEST)).rejects.toThrow(SeparatorError);
    const html = vi.fn(async () => new Response("<h1>502</h1>", { status: 502 }));
    await expect(modalSeparator({ url: "https://worker.test", token: "t", proxyKey: "wk-1", proxySecret: "ws-1", fetch: html }).start(REQUEST)).rejects.toThrow(SeparatorError);
  });
});

describe("mock separator", () => {
  const queuedAt = Date.parse("2026-11-30T12:00:00Z");
  const queued: JobStatus = { jobId: REQUEST.jobId, state: "running", stage: "queued", progress: 0, hash: null, createdAt: queuedAt - 5000, updatedAt: queuedAt };

  test("walks a job through queued, starting and separating to done", () => {
    expect(mockJobView(queued, queuedAt + 1000)).toEqual(queued);
    expect(mockJobView(queued, queuedAt + 3500)).toMatchObject({ state: "running", stage: "starting", progress: 0.5 });
    expect(mockJobView(queued, queuedAt + 12500)).toMatchObject({ state: "running", stage: "separating", progress: 0.5 });
    const done = mockJobView(queued, queuedAt + 60000);
    const hash = mockHash(REQUEST.jobId);
    expect(HASH_PATTERN.test(hash)).toBe(true);
    expect(done).toMatchObject({ state: "done", hash, stems: { drums: stemKey(hash, "drums") } });
  });

  test("leaves a job that isn't queued alone", () => {
    const uploading: JobStatus = { ...queued, stage: "uploading" };
    expect(mockJobView(uploading, queuedAt + 60000)).toBe(uploading);
  });

  test("is used everywhere but production, and production refuses rather than mock", () => {
    const env = { SEPARATOR_URL: "https://worker.test", SEPARATOR_TOKEN: "t".repeat(64), SEPARATOR_PROXY_KEY: "wk-1", SEPARATOR_PROXY_SECRET: "ws-1" };
    expect(separatorFromEnv({ ...env, VERCEL_ENV: "production" })?.mock).toBe(false);
    expect(separatorFromEnv({ ...env, VERCEL_ENV: "preview" })?.mock).toBe(true);
    expect(separatorFromEnv({ SEPARATOR_URL: env.SEPARATOR_URL, VERCEL_ENV: "production" })).toBeNull();
  });
});
