import { STEM_NAMES, stemKey, type CacheEntry, type JobStatus, type Stage, type StemMap } from "@stem-player-web/core";
import { describe, expect, test, vi } from "vitest";
import type { CreateJobResponse, JobResponse } from "./jobs";
import { POLL_MS, checkFile, contentTypeOf, createSeparate, type SeparateDeps } from "./separate";

const HASH = "0123456789abcdef0123456789abcdef";
const JOB_ID = "3b241101-e2bb-4255-8caf-4136c566a962";
const song = (name = "Song.mp3", size = 1000) => new File([new Uint8Array(size)], name);
const stemUrls = Object.fromEntries(STEM_NAMES.map((name) => [name, `https://bucket.test/${stemKey(HASH, name)}?get`])) as StemMap<string>;

function job(fields: Partial<JobStatus>): JobStatus {
  return { jobId: JOB_ID, state: "running", stage: "queued", progress: 0, hash: null, createdAt: 0, updatedAt: 0, ...fields } as JobStatus;
}

// A server that answers the create call, then the start call, then each poll
// with the next status in `polls`.
function server(created: CreateJobResponse | Response, start: JobResponse | Response, polls: (JobResponse | Error)[] = []) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.startsWith("https://bucket.test/stems/")) return new Response(`bytes of ${url}`);
    if (url === "/api/jobs") return created instanceof Response ? created : Response.json(created, { status: 201 });
    if (url.endsWith("/start")) return start instanceof Response ? start : Response.json(start);
    const next = polls.shift();
    if (!next) throw new Error(`unexpected poll ${url}`);
    if (next instanceof Error) throw next;
    return Response.json(next);
  });
  return { fetch, calls };
}

function setup(fetch: SeparateDeps["fetch"], overrides: Partial<SeparateDeps> = {}) {
  let clock = 0;
  const deps: SeparateDeps = {
    fetch,
    upload: vi.fn(async (_url, _file, _type, onProgress) => {
      onProgress(0.5);
      onProgress(1);
    }),
    songSeconds: async () => 180,
    cacheId: async () => `${HASH}-htdemucs`,
    save: vi.fn(async (id, title, model, stems) => ({ id, title, model, stems, lastUsed: 1, demo: false }) satisfies CacheEntry),
    sleep: vi.fn(async (ms: number) => void (clock += ms)),
    now: () => clock,
    ...overrides,
  };
  const api = createSeparate(deps);
  const stages: Stage[] = [];
  const progress: number[] = [];
  api.onStage((stage) => stages.push(stage));
  api.onProgress((value) => progress.push(value));
  return { api, deps, stages, progress };
}

const done = job({ state: "done", stage: "separating", progress: 1, hash: HASH, stems: Object.fromEntries(STEM_NAMES.map((n) => [n, stemKey(HASH, n)])) as StemMap<string> });

describe("checkFile", () => {
  test("turns away the wrong type and an empty or huge file", () => {
    expect(checkFile(song("notes.txt"))).toMatch(/file type/);
    expect(checkFile(song("Song.mp3", 0))).toMatch(/empty/);
    expect(checkFile({ name: "big.wav", type: "", size: 100_000_001 })).toMatch(/100 MB/);
    expect(checkFile(song("Song.FLAC"))).toBeNull();
  });
});

describe("contentTypeOf", () => {
  test("keeps a type the API takes and maps the rest from the extension", () => {
    expect(contentTypeOf({ name: "a.wav", type: "audio/x-wav" })).toBe("audio/x-wav");
    expect(contentTypeOf({ name: "a.flac", type: "" })).toBe("audio/flac");
    expect(contentTypeOf({ name: "a.m4a", type: "application/octet-stream" })).toBe("audio/mp4");
    expect(contentTypeOf({ name: "a.ogg", type: "audio/ogg" })).toBeUndefined();
  });
});

describe("separate", () => {
  test("uploads, starts, polls and saves the stems under the song's hash", async () => {
    const { fetch, calls } = server(
      { ok: true, cached: false, jobId: JOB_ID, uploadUrl: "https://bucket.test/uploads/x?put", contentType: "audio/wav" },
      { ok: true, job: job({ stage: "queued" }) },
      [{ ok: true, job: job({ stage: "starting", progress: 0.5 }) }, { ok: true, job: job({ stage: "separating", progress: 0.4 }) }, { ok: true, job: done, stems: stemUrls }],
    );
    const { api, deps, stages, progress } = setup(fetch);
    const result = await api.separate(song("My Song.wav"), "htdemucs", "turnstile-token");

    expect(result).toMatchObject({ ok: true, entry: { id: `${HASH}-htdemucs`, title: "My Song" } });
    expect(stages).toEqual(["uploading", "queued", "starting", "separating"]);
    expect(progress.slice(0, 4)).toEqual([0, 0.5, 1, 1]);
    expect(deps.upload).toHaveBeenCalledWith("https://bucket.test/uploads/x?put", expect.any(File), "audio/wav", expect.any(Function));
    expect(deps.sleep).toHaveBeenCalledWith(POLL_MS);

    const create = calls[0];
    expect((create.init?.headers as Record<string, string>)["x-turnstile-token"]).toBe("turnstile-token");
    expect(JSON.parse(create.init?.body as string)).toEqual({ size: 1000, contentType: "audio/wav", model: "htdemucs", hash: HASH });
    expect(calls[1].url).toBe(`/api/jobs/${JOB_ID}/start`);

    const saved = vi.mocked(deps.save).mock.calls[0][3];
    expect(await saved.drums.text()).toBe(`bytes of ${stemUrls.drums}`);
  });

  test("a cached song skips the upload and the job", async () => {
    const { fetch, calls } = server({ ok: true, cached: true, stems: stemUrls }, new Response(null, { status: 500 }));
    const { api, deps, stages } = setup(fetch);
    expect((await api.separate(song(), "htdemucs", "t")).ok).toBe(true);
    expect(deps.upload).not.toHaveBeenCalled();
    expect(calls.some((c) => c.url.endsWith("/start"))).toBe(false);
    expect(stages).toEqual(["uploading"]);
  });

  test("with no bucket behind the deploy, skips the PUT", async () => {
    const { fetch } = server({ ok: true, cached: false, jobId: JOB_ID, uploadUrl: null, contentType: "audio/mpeg" }, { ok: true, job: done, stems: stemUrls });
    const { api, deps } = setup(fetch);
    expect((await api.separate(song(), "htdemucs", "t")).ok).toBe(true);
    expect(deps.upload).not.toHaveBeenCalled();
  });

  test("names the entry by the worker's hash when the browser can't hash", async () => {
    const { fetch, calls } = server({ ok: true, cached: false, jobId: JOB_ID, uploadUrl: null, contentType: "audio/mpeg" }, { ok: true, job: done, stems: stemUrls });
    const result = await setup(fetch, { cacheId: async () => null }).api.separate(song(), "htdemucs", "t");
    expect(result).toMatchObject({ ok: true, entry: { id: `${HASH}-htdemucs` } });
    expect(JSON.parse(calls[0].init?.body as string).hash).toBeUndefined();
  });

  test("checks the song before sending anything", async () => {
    const { fetch } = server({ ok: true, cached: true, stems: stemUrls }, { ok: true, job: done });
    const { api } = setup(fetch, { songSeconds: async () => 601 });
    expect(await api.separate(song(), "htdemucs", "t")).toEqual({ ok: false, message: "Songs can be up to 10 minutes long." });
    expect(fetch).not.toHaveBeenCalled();
  });

  test("turns away a huge file without reading a byte of it", async () => {
    const { fetch } = server({ ok: true, cached: true, stems: stemUrls }, { ok: true, job: done });
    const songSeconds = vi.fn(async () => 10);
    const cacheId = vi.fn(async () => null);
    const { api } = setup(fetch, { songSeconds, cacheId });
    const huge = { name: "video.mp4", type: "video/mp4", size: 4_000_000_000, arrayBuffer: () => Promise.reject(new Error("read")) } as unknown as File;
    expect(await api.separate(huge, "htdemucs", "t")).toEqual({ ok: false, message: "Songs can be up to 100 MB." });
    expect(songSeconds).not.toHaveBeenCalled();
    expect(cacheId).not.toHaveBeenCalled();
  });

  test("a length that can't be read lets the song through", async () => {
    const { fetch } = server({ ok: true, cached: true, stems: stemUrls }, { ok: true, job: done });
    const { api } = setup(fetch, { songSeconds: () => Promise.reject(new DOMException("no", "NotReadableError")) });
    expect((await api.separate(song(), "htdemucs", "t")).ok).toBe(true);
  });

  test("passes on the API's own message", async () => {
    const refused = Response.json({ ok: false, error: "rate_limited", message: "That's all the songs for today." }, { status: 429 });
    const { fetch } = server(refused, { ok: true, job: done });
    const { api } = setup(fetch);
    expect(await api.separate(song(), "htdemucs", "t")).toEqual({ ok: false, message: "That's all the songs for today." });
  });

  test("explains a failed job by its code", async () => {
    const { fetch } = server({ ok: true, cached: false, jobId: JOB_ID, uploadUrl: null, contentType: "audio/mpeg" }, { ok: true, job: job({}) }, [
      { ok: true, job: job({ state: "failed", stage: "separating", code: "decode" }) },
    ]);
    expect(await setup(fetch).api.separate(song(), "htdemucs", "t")).toEqual({ ok: false, message: "That file couldn't be read as audio." });
  });

  test("rides out a dropped poll or two", async () => {
    const offline = new TypeError("Failed to fetch");
    const { fetch } = server({ ok: true, cached: false, jobId: JOB_ID, uploadUrl: null, contentType: "audio/mpeg" }, { ok: true, job: job({}) }, [offline, offline, { ok: true, job: done, stems: stemUrls }]);
    expect((await setup(fetch).api.separate(song(), "htdemucs", "t")).ok).toBe(true);
  });

  test("gives up after three dropped polls in a row", async () => {
    const offline = new TypeError("Failed to fetch");
    const { fetch } = server({ ok: true, cached: false, jobId: JOB_ID, uploadUrl: null, contentType: "audio/mpeg" }, { ok: true, job: job({}) }, [offline, offline, offline]);
    expect(await setup(fetch).api.separate(song(), "htdemucs", "t")).toMatchObject({ ok: false, message: expect.stringMatching(/reach the server/) });
  });

  test("stops waiting on a job that never finishes", async () => {
    const queued = { ok: true as const, job: job({}) };
    const { fetch } = server({ ok: true, cached: false, jobId: JOB_ID, uploadUrl: null, contentType: "audio/mpeg" }, queued, Array(700).fill(queued));
    expect(await setup(fetch).api.separate(song(), "htdemucs", "t")).toEqual({ ok: false, message: "Separating took too long." });
  });

  test("reports a failed upload", async () => {
    const { fetch } = server({ ok: true, cached: false, jobId: JOB_ID, uploadUrl: "https://bucket.test/u", contentType: "audio/mpeg" }, { ok: true, job: done });
    const upload = vi.fn(async () => Promise.reject(new Error("403")));
    expect(await setup(fetch, { upload }).api.separate(song(), "htdemucs", "t")).toEqual({ ok: false, message: "The upload didn't finish. Try again." });
  });

  test("an unsubscribed handler hears nothing more", async () => {
    const { fetch } = server({ ok: true, cached: true, stems: stemUrls }, { ok: true, job: done });
    const { api } = setup(fetch);
    const heard: Stage[] = [];
    api.onStage((stage) => heard.push(stage))();
    await api.separate(song(), "htdemucs", "t");
    expect(heard).toEqual([]);
  });
});
