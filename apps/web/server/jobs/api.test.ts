import {
  JOB_ID_PATTERN,
  JOB_TTL_SECONDS,
  UPLOAD_URL_TTL_SECONDS,
  SEPARATION_PAUSED_KEY,
  STEM_NAMES,
  jobKey,
  separationsTodayKey,
  stemKey,
  type JobStatus,
  type SeparateRequest,
  type SeparateResponse,
  type StemMap,
} from "@stem-player-web/core";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { CreateJobResponse, JobResponse } from "../../lib/stemApi/jobs";
import { utcDay, type Redis } from "../limits";
import { mockSeparator, modalSeparator, SeparatorTimeout, type Separator } from "../modal";
import { mockStorage, type ObjectInfo, type Storage } from "../r2";
import { createJobsApi, jobsPath, pendingUploadKey, type JobsOptions, type JobsRequest } from "./api";
import { memoryRedis } from "./memoryRedis";

const HASH = "0123456789abcdef0123456789abcdef";
const TEST_SECRET = "1x0000000000000000000000000000000AA";
const WORKER_HASH = "fedcba9876543210fedcba9876543210";
const SONG = { size: 5_000_000, contentType: "audio/mpeg", model: "htdemucs" };
const quiet = { log() {}, warn() {}, error() {} };

// A bucket that holds whatever the test puts in it and signs nothing for real.
// A bare number is an object of that size uploaded as audio/mpeg.
type FakeObject = number | ObjectInfo;
// `lifetimes` records how long each URL was signed for.
function fakeStorage(objects: Record<string, FakeObject> = {}): Storage & { objects: Record<string, FakeObject>; lifetimes: Record<string, number> } {
  const lifetimes: Record<string, number> = {};
  return {
    mock: false,
    objects,
    lifetimes,
    uploadUrl: (key, size, contentType, expiresIn) => {
      lifetimes[`PUT ${key}`] = expiresIn;
      return `https://bucket.test/${key}?put&size=${size}&type=${encodeURIComponent(contentType)}`;
    },
    downloadUrl: (key, expiresIn) => {
      lifetimes[`GET ${key}`] = expiresIn;
      return `https://bucket.test/${key}?get`;
    },
    head: async (key) => {
      const found = objects[key];
      return found === undefined ? null : typeof found === "number" ? { size: found, contentType: "audio/mpeg" } : found;
    },
  };
}

function workerStub(reply: SeparateResponse | Error): Separator & { calls: SeparateRequest[] } {
  const calls: SeparateRequest[] = [];
  return {
    mock: false,
    calls,
    async start(request) {
      calls.push(request);
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
}

let clock: number;
let redis: Redis;
let turnstile: { success: boolean; action?: string; hostname?: string };
const fetch = vi.fn(async () => Response.json(turnstile));

beforeEach(() => {
  clock = Date.parse("2026-11-30T18:00:00Z");
  redis = memoryRedis(() => clock);
  turnstile = { success: true, action: "separate", hostname: "stems.test" };
  fetch.mockClear();
});

function api(options: JobsOptions = {}) {
  return createJobsApi({
    env: { TURNSTILE_SECRET_KEY: "secret", FEEDBACK_ALLOWED_ORIGINS: "https://stems.test", VERCEL_ENV: "production" },
    fetch,
    now: () => clock,
    log: quiet,
    redis,
    storage: fakeStorage(),
    separator: workerStub({ ok: true, hash: WORKER_HASH, cached: false }),
    ...options,
  });
}

function post(body: object, { ip = "203.0.113.5", token = "token" } = {}): JobsRequest {
  return {
    method: "POST",
    path: [],
    headers: { "content-type": "application/json", "x-turnstile-token": token, host: "stems.test" },
    body: JSON.stringify(body),
    ip,
  };
}

const call = (method: string, path: string[]): JobsRequest => ({ method, path, headers: {}, body: "", ip: "203.0.113.5" });

async function redisGet(key: string) {
  const [value] = await redis.transaction([["GET", key]]);
  return value as string | null;
}

async function createJob(handle: ReturnType<typeof api>, body: object = SONG) {
  const res = await handle(post(body));
  expect(res.status).toBe(201);
  return JSON.parse(res.body) as Extract<CreateJobResponse, { cached: false }>;
}

describe("kill switch", () => {
  test("pauses every endpoint", async () => {
    const handle = api();
    const { jobId } = await createJob(handle);
    await redis.transaction([["SET", SEPARATION_PAUSED_KEY, "1"]]);
    for (const req of [post(SONG), call("POST", [jobId, "start"]), call("GET", [jobId])]) {
      const res = await handle(req);
      expect(res.status).toBe(503);
      expect(JSON.parse(res.body).error).toBe("paused");
    }
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("reads as paused when Redis is down", async () => {
    const fail = async () => Promise.reject(new Error("unreachable"));
    const down: Redis = { command: fail, transaction: fail };
    const res = await api({ redis: down })(post(SONG));
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body).error).toBe("paused");
  });
});

describe("configuration", () => {
  test("refuses to run without Redis", async () => {
    const res = await api({ redis: null })(call("GET", ["3b241101-e2bb-4255-8caf-4136c566a962"]));
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body).error).toBe("not_configured");
  });

  test.each([[{ VERCEL: "1" }], [{ VERCEL_ENV: "production" }], [{ VERCEL_ENV: "preview" }]])(
    "never keeps jobs in memory in a Vercel environment (%o)",
    async (vercel) => {
      const handle = createJobsApi({ env: { TURNSTILE_SECRET_KEY: TEST_SECRET, ...vercel }, log: quiet, storage: mockStorage(), separator: mockSeparator });
      const res = await handle(call("GET", ["3b241101-e2bb-4255-8caf-4136c566a962"]));
      expect(JSON.parse(res.body).error).toBe("not_configured");
    },
  );

  test("keeps jobs in memory for a plain local run", async () => {
    const handle = createJobsApi({ env: { TURNSTILE_SECRET_KEY: TEST_SECRET }, log: quiet, storage: mockStorage(), separator: mockSeparator });
    expect((await handle(call("GET", ["3b241101-e2bb-4255-8caf-4136c566a962"]))).status).toBe(404);
  });

  test("refuses to run when production has no usable worker settings", async () => {
    expect((await api({ separator: null })(post(SONG))).status).toBe(500);
  });

  test("refuses to run without the Turnstile secret", async () => {
    const res = await api({ env: { VERCEL_ENV: "production" } })(post(SONG));
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body).error).toBe("not_configured");
  });

  test("production never falls back to the mock bucket or worker", async () => {
    expect((await api({ storage: mockStorage() })(post(SONG))).status).toBe(500);
    expect((await api({ separator: mockSeparator })(post(SONG))).status).toBe(500);
  });
});

describe("POST /api/jobs", () => {
  test.each([
    [{ ...SONG, size: 100_000_001 }, 413, "too_large"],
    [{ ...SONG, size: 0 }, 400, "invalid_field"],
    [{ ...SONG, contentType: "audio/ogg" }, 415, "unsupported_type"],
    [{ ...SONG, model: "htdemucs_ft" }, 400, "unsupported_model"],
    [{ ...SONG, hash: "../stems" }, 400, "invalid_field"],
  ])("refuses %o before any outside call", async (body, status, code) => {
    const res = await api()(post(body));
    expect(res.status).toBe(status);
    expect(JSON.parse(res.body).error).toBe(code);
    expect(fetch).not.toHaveBeenCalled();
  });

  test("needs a Turnstile token that Cloudflare accepts for this form and host", async () => {
    expect((await api()(post(SONG, { token: "" }))).status).toBe(403);
    turnstile = { success: true, action: "feedback", hostname: "stems.test" };
    expect((await api()(post(SONG))).status).toBe(403);
    turnstile = { success: true, action: "separate", hostname: "evil.test" };
    expect((await api()(post(SONG))).status).toBe(403);
    turnstile = { success: false };
    expect((await api()(post(SONG))).status).toBe(403);
  });

  test("with Cloudflare's test secret off production, takes its answers that name no form", async () => {
    turnstile = { success: true, hostname: "example.com" };
    const res = await api({ env: { TURNSTILE_SECRET_KEY: TEST_SECRET }, storage: mockStorage(), separator: mockSeparator })(post(SONG));
    expect(res.status).toBe(201);
  });

  test("production refuses to run on Cloudflare's test secret", async () => {
    const res = await api({ env: { TURNSTILE_SECRET_KEY: TEST_SECRET, FEEDBACK_ALLOWED_ORIGINS: "https://stems.test", VERCEL_ENV: "production" } })(post(SONG));
    expect(res.status).toBe(500);
  });

  test("with a real secret, checks the action and hostname off production too", async () => {
    const preview = { TURNSTILE_SECRET_KEY: "secret", FEEDBACK_ALLOWED_ORIGINS: "https://stems.test" };
    turnstile = { success: true, action: "feedback", hostname: "stems.test" };
    expect((await api({ env: preview, storage: mockStorage(), separator: mockSeparator })(post(SONG))).status).toBe(403);
  });

  test("takes the hostnames from the env, not the request's Host header", async () => {
    turnstile = { success: true, action: "separate", hostname: "evil.test" };
    const req = post(SONG);
    req.headers.host = "evil.test";
    expect((await api()(req)).status).toBe(403);
    turnstile = { success: true, action: "separate", hostname: "stems.test" };
    const noHost = post(SONG);
    delete noHost.headers.host;
    expect((await api()(noHost)).status).toBe(201);
  });

  test("signs the PUT for five minutes and stem GETs for ten at most", async () => {
    const storage = fakeStorage(Object.fromEntries(STEM_NAMES.map((name) => [stemKey(HASH, name), 1000])));
    const { jobId } = await createJob(api({ storage }));
    expect(storage.lifetimes[`PUT uploads/${jobId}`]).toBe(UPLOAD_URL_TTL_SECONDS);
    expect(UPLOAD_URL_TTL_SECONDS).toBe(300);
    await api({ storage })(post({ ...SONG, hash: HASH }));
    expect(storage.lifetimes[`GET ${stemKey(HASH, "vocals")}`]).toBeLessThanOrEqual(600);
  });

  test("refuses a body that isn't JSON, or is over 1 KB, before any outside call", async () => {
    const notJson = { ...post(SONG), headers: { ...post(SONG).headers, "content-type": "text/plain" } };
    expect((await api()(notJson)).status).toBe(415);
    expect((await api()({ ...post(SONG), tooLarge: true })).status).toBe(413);
    expect((await api()({ ...post(SONG), body: JSON.stringify({ ...SONG, padding: "x".repeat(1100) }) })).status).toBe(413);
    expect((await api()({ ...post(SONG), body: "{nope" })).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  test.each([[2.5], ["5000000"], [Number.MAX_SAFE_INTEGER + 2], [-1]])("refuses a size of %o", async (size) => {
    const res = await api()(post({ ...SONG, size }));
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body)).toMatchObject({ error: "invalid_field", field: "size" });
    expect(fetch).not.toHaveBeenCalled();
  });

  test("answers 503 when the daily limits can't be counted", async () => {
    const counting: Redis = { command: redis.command.bind(redis), transaction: () => Promise.reject(new Error("Upstash down")) };
    const res = await api({ redis: counting })(post(SONG));
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body).error).toBe("unavailable");
  });

  test("creates a job and a PUT URL with the declared size and type signed in", async () => {
    const res = await createJob(api());
    expect(res.jobId).toMatch(JOB_ID_PATTERN);
    expect(res.uploadUrl).toBe(`https://bucket.test/uploads/${res.jobId}?put&size=5000000&type=audio%2Fmpeg`);
    expect(res.contentType).toBe("audio/mpeg");
    const job = JSON.parse((await redisGet(jobKey(res.jobId)))!) as JobStatus;
    expect(job).toMatchObject({ state: "running", stage: "uploading", progress: 0, hash: null });
  });

  test("normalises the declared type and signs that one", async () => {
    const res = await createJob(api(), { ...SONG, contentType: "Audio/X-WAV; codecs=1" });
    expect(res.contentType).toBe("audio/x-wav");
    expect(res.uploadUrl).toContain("type=audio%2Fx-wav");
  });

  test("a job record expires after a day", async () => {
    const { jobId } = await createJob(api());
    clock += (JOB_TTL_SECONDS - 1) * 1000;
    expect(await redisGet(jobKey(jobId))).not.toBeNull();
    clock += 2000;
    expect(await redisGet(jobKey(jobId))).toBeNull();
  });

  test("returns cached stems for a known hash, with no upload and no count against the limits", async () => {
    const objects = Object.fromEntries(STEM_NAMES.map((name) => [stemKey(HASH, name), 1000]));
    const res = await api({ storage: fakeStorage(objects) })(post({ ...SONG, hash: HASH }));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.body) as CreateJobResponse;
    expect(body).toEqual({ ok: true, cached: true, stems: Object.fromEntries(STEM_NAMES.map((name) => [name, `https://bucket.test/${stemKey(HASH, name)}?get`])) });
    expect(await redisGet(separationsTodayKey(utcDay(clock)))).toBeNull();
  });

  test("an unknown hash gets a normal job, and nothing is stored under it", async () => {
    const storage = fakeStorage({ [stemKey(HASH, "vocals")]: 1000 });
    const res = await createJob(api({ storage }), { ...SONG, hash: HASH });
    const job = JSON.parse((await redisGet(jobKey(res.jobId)))!) as JobStatus;
    expect(job.hash).toBeNull();
    expect(await redisGet(pendingUploadKey(res.jobId))).not.toContain(HASH);
  });

  test("allows three songs a day per IP", async () => {
    const handle = api();
    for (let i = 0; i < 3; i++) await createJob(handle);
    const res = await handle(post(SONG));
    expect(res.status).toBe(429);
    expect(res.headers["Retry-After"]).toBe(String(6 * 60 * 60));
    expect((await handle(post(SONG, { ip: "198.51.100.7" }))).status).toBe(201);
  });

  test("allows fifty songs a day overall", async () => {
    const handle = api();
    for (let i = 0; i < 50; i++) expect((await handle(post(SONG, { ip: `10.0.0.${i}` }))).status).toBe(201);
    expect((await handle(post(SONG, { ip: "10.0.1.1" }))).status).toBe(429);
  });
});

describe("POST /api/jobs/:id/start", () => {
  test("hands an uploaded song to the worker once", async () => {
    const storage = fakeStorage();
    const separator = workerStub({ ok: true, hash: WORKER_HASH, cached: false });
    const handle = api({ storage, separator });
    const { jobId } = await createJob(handle);
    storage.objects[`uploads/${jobId}`] = SONG.size;

    const res = await handle(call("POST", [jobId, "start"]));
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as JobResponse).job).toMatchObject({ state: "running", stage: "queued" });
    expect(separator.calls).toEqual([{ jobId, uploadKey: `uploads/${jobId}`, model: "htdemucs" }]);

    const again = await handle(call("POST", [jobId, "start"]));
    expect(again.status).toBe(409);
    expect(separator.calls).toHaveLength(1);
  });

  test("puts the claim back even when the HEAD used up the whole deadline", async () => {
    const storage = fakeStorage();
    const hanging: Storage = {
      ...storage,
      head: (_key, signal) => new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason))),
    };
    const { jobId } = await createJob(api({ storage }));
    // Like Upstash's fetch, a command on a spent signal fails.
    const command = redis.command.bind(redis);
    redis.command = async (cmd, signal) => (signal?.aborted ? Promise.reject(signal.reason) : command(cmd, signal));
    expect((await api({ storage: hanging, deadlineMs: 20 })(call("POST", [jobId, "start"]))).status).toBe(503);
    storage.objects[`uploads/${jobId}`] = SONG.size;
    expect((await api({ storage })(call("POST", [jobId, "start"]))).status).toBe(200);
  });

  test("a put-back that fails is logged and the answer still goes out", async () => {
    const error = vi.fn();
    const handle = api({ log: { ...quiet, error } });
    const { jobId } = await createJob(handle);
    const command = redis.command.bind(redis);
    redis.command = async (cmd, signal) => (cmd[0] === "SET" && cmd[1] === pendingUploadKey(jobId) ? Promise.reject(new Error("Upstash down")) : command(cmd, signal));
    expect((await handle(call("POST", [jobId, "start"]))).status).toBe(409);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("upload claim back"), "Upstash down");
  });

  test("waits for the upload and can be tried again", async () => {
    const storage = fakeStorage();
    const handle = api({ storage });
    const { jobId } = await createJob(handle);
    expect((await handle(call("POST", [jobId, "start"]))).status).toBe(409);
    storage.objects[`uploads/${jobId}`] = SONG.size;
    expect((await handle(call("POST", [jobId, "start"]))).status).toBe(200);
  });

  test("refuses an upload whose size isn't the declared one", async () => {
    const storage = fakeStorage();
    const separator = workerStub({ ok: true, hash: WORKER_HASH, cached: false });
    const handle = api({ storage, separator });
    const { jobId } = await createJob(handle);
    storage.objects[`uploads/${jobId}`] = SONG.size + 1;
    const res = await handle(call("POST", [jobId, "start"]));
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error).toBe("upload_mismatch");
    expect(separator.calls).toHaveLength(0);
  });

  test("refuses an upload whose type isn't the declared one", async () => {
    const storage = fakeStorage();
    const separator = workerStub({ ok: true, hash: WORKER_HASH, cached: false });
    const handle = api({ storage, separator });
    const { jobId } = await createJob(handle);
    storage.objects[`uploads/${jobId}`] = { size: SONG.size, contentType: "text/html" };
    expect((await handle(call("POST", [jobId, "start"]))).status).toBe(400);
    expect(separator.calls).toHaveLength(0);
  });

  test("finishes straight away when the worker already has the stems", async () => {
    const storage = fakeStorage();
    const stems = Object.fromEntries(STEM_NAMES.map((name) => [name, stemKey(WORKER_HASH, name)])) as Record<(typeof STEM_NAMES)[number], string>;
    const handle = api({ storage, separator: workerStub({ ok: true, hash: WORKER_HASH, cached: true, stems }) });
    const { jobId } = await createJob(handle);
    storage.objects[`uploads/${jobId}`] = SONG.size;
    const body = JSON.parse((await handle(call("POST", [jobId, "start"]))).body) as JobResponse;
    expect(body.job).toMatchObject({ state: "done", hash: WORKER_HASH });
    expect(body.stems?.bass).toBe(`https://bucket.test/${stemKey(WORKER_HASH, "bass")}?get`);
    expect(JSON.parse((await redisGet(jobKey(jobId)))!).state).toBe("done");
  });

  test("records the worker's refusal", async () => {
    const storage = fakeStorage();
    const handle = api({ storage, separator: workerStub({ ok: false, code: "too_long", message: "over the limit" }) });
    const { jobId } = await createJob(handle);
    storage.objects[`uploads/${jobId}`] = SONG.size;
    const body = JSON.parse((await handle(call("POST", [jobId, "start"]))).body) as JobResponse;
    expect(body.job).toMatchObject({ state: "failed", code: "too_long" });
  });

  test("marks the job failed when the worker can't be reached", async () => {
    const storage = fakeStorage();
    const handle = api({ storage, separator: workerStub(new Error("down")) });
    const { jobId } = await createJob(handle);
    storage.objects[`uploads/${jobId}`] = SONG.size;
    expect((await handle(call("POST", [jobId, "start"]))).status).toBe(502);
    expect(JSON.parse((await redisGet(jobKey(jobId)))!)).toMatchObject({ state: "failed", code: "internal" });
  });

  // The worker's error replies: a SeparateResponse-shaped body with an error status.
  test.each([
    [503, "internal", 503, "paused", "internal"],
    [401, "internal", 502, "separator_error", "internal"],
    [400, "decode", 502, "separator_error", "internal"],
    [500, "write", 502, "separator_error", "write"],
  ] as const)("a %i from the worker fails the job", async (status, bodyCode, httpStatus, error, recorded) => {
    const storage = fakeStorage();
    const workerFetch = vi.fn(async () => Response.json({ ok: false, code: bodyCode, message: "refused" }, { status }));
    const separator = modalSeparator({ url: "https://worker.test", token: "t", proxyKey: "wk-1", proxySecret: "ws-1", fetch: workerFetch });
    const handle = api({ storage, separator });
    const { jobId } = await createJob(handle);
    storage.objects[`uploads/${jobId}`] = SONG.size;
    const res = await handle(call("POST", [jobId, "start"]));
    expect(res.status).toBe(httpStatus);
    expect(JSON.parse(res.body).error).toBe(error);
    expect(JSON.parse((await redisGet(jobKey(jobId)))!)).toMatchObject({ state: "failed", code: recorded });
  });

  test("a worker slow to answer leaves the job running for the page to poll", async () => {
    const storage = fakeStorage();
    const handle = api({ storage, separator: workerStub(new SeparatorTimeout("slow")) });
    const { jobId } = await createJob(handle);
    storage.objects[`uploads/${jobId}`] = SONG.size;
    const res = await handle(call("POST", [jobId, "start"]));
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as JobResponse).job).toMatchObject({ state: "running", stage: "queued" });
    expect(JSON.parse((await redisGet(jobKey(jobId)))!).state).toBe("running");
  });

  // A worker that writes the job's record itself, then answers.
  async function startAgainstWorker(write: (job: JobStatus) => JobStatus | null, status: number, body: object) {
    const storage = fakeStorage();
    let jobId = "";
    const workerFetch = vi.fn(async () => {
      const current = JSON.parse((await redisGet(jobKey(jobId)))!) as JobStatus;
      const written = write(current);
      if (written) await redis.command(["SET", jobKey(jobId), JSON.stringify(written), "XX", "KEEPTTL"]);
      return Response.json(body, { status });
    });
    const handle = api({ storage, separator: modalSeparator({ url: "https://worker.test", token: "t", proxyKey: "wk-1", proxySecret: "ws-1", fetch: workerFetch }) });
    ({ jobId } = await createJob(handle));
    storage.objects[`uploads/${jobId}`] = SONG.size;
    const res = await handle(call("POST", [jobId, "start"]));
    return { res, record: JSON.parse((await redisGet(jobKey(jobId)))!) as JobStatus };
  }

  const finished = (job: JobStatus): JobStatus => ({
    ...job,
    state: "done",
    stage: "separating",
    progress: 1,
    hash: WORKER_HASH,
    stems: Object.fromEntries(STEM_NAMES.map((name) => [name, stemKey(WORKER_HASH, name)])) as StemMap<string>,
    updatedAt: job.updatedAt + 1,
  });

  test("a 409 returns the finished record as it stands", async () => {
    const { res, record } = await startAgainstWorker(finished, 409, { ok: false, code: "internal", message: "job already finished" });
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as JobResponse).job).toEqual(record);
    expect(record.state).toBe("done");
  });

  test("a 404 from the worker fails the job as internal", async () => {
    const { res, record } = await startAgainstWorker(() => null, 404, { ok: false, code: "internal", message: "no job record" });
    expect(res.status).toBe(502);
    expect(record).toMatchObject({ state: "failed", code: "internal" });
  });

  test("never rewrites a record the worker has already finished", async () => {
    const { record } = await startAgainstWorker(finished, 500, { ok: false, code: "write", message: "R2 is down" });
    expect(record.state).toBe("done");
    const refused = await startAgainstWorker(finished, 200, { ok: false, code: "decode", message: "not audio" });
    expect(refused.record.state).toBe("done");
  });

  test("never brings back a job record that expired mid-start", async () => {
    const storage = fakeStorage();
    const handle = api({ storage });
    const { jobId } = await createJob(handle);
    storage.objects[`uploads/${jobId}`] = SONG.size;
    // The record expires between the start's read and its write.
    const command = redis.command.bind(redis);
    redis.command = async (cmd, signal) => {
      if (cmd[0] === "SET" && cmd[1] === jobKey(jobId)) await command(["DEL", jobKey(jobId)]);
      return command(cmd, signal);
    };
    expect((await handle(call("POST", [jobId, "start"]))).status).toBe(404);
    expect(await redisGet(jobKey(jobId))).toBeNull();
  });

  test("a job that doesn't exist is not found", async () => {
    expect((await api()(call("POST", ["3b241101-e2bb-4255-8caf-4136c566a962", "start"]))).status).toBe(404);
  });
});

describe("stale jobs", () => {
  const jobId = "3b241101-e2bb-4255-8caf-4136c566a962";
  const record = (stage: string, idleMs: number) => ({ jobId, state: "running", stage, progress: 0.3, hash: null, createdAt: clock - idleMs, updatedAt: clock - idleMs });

  test.each([
    ["separating", 5 * 60 * 1000, "running"],
    ["separating", 7 * 60 * 1000, "failed"],
    ["queued", 10 * 60 * 1000, "running"],
    ["queued", 16 * 60 * 1000, "failed"],
    ["uploading", 60 * 60 * 1000, "running"],
  ])("a %s job idle for %i ms reads as %s", async (stage, idle, state) => {
    await redis.command(["SET", jobKey(jobId), JSON.stringify(record(stage, idle))]);
    const body = JSON.parse((await api()(call("GET", [jobId]))).body) as JobResponse;
    expect(body.job.state).toBe(state);
    if (state === "failed") expect(body.job).toMatchObject({ code: "timeout" });
  });
});

describe("GET /api/jobs/:id", () => {
  test("walks a mock job to the demo song's stems", async () => {
    turnstile = { success: true };
    const handle = api({ env: { TURNSTILE_SECRET_KEY: TEST_SECRET }, storage: mockStorage("/demo"), separator: mockSeparator });
    const created = JSON.parse((await handle(post(SONG))).body) as Extract<CreateJobResponse, { cached: false }>;
    expect(created.uploadUrl).toBeNull();
    expect((await handle(call("POST", [created.jobId, "start"]))).status).toBe(200);

    clock += 4000;
    expect((JSON.parse((await handle(call("GET", [created.jobId]))).body) as JobResponse).job.stage).toBe("starting");
    clock += 60_000;
    const done = JSON.parse((await handle(call("GET", [created.jobId]))).body) as JobResponse;
    expect(done.job.state).toBe("done");
    expect(done.stems?.vocals).toBe("/demo/demo/vocals.m4a");
  });

  test("never signs stems outside the job's own hash", async () => {
    const jobId = "3b241101-e2bb-4255-8caf-4136c566a962";
    const stems = Object.fromEntries(STEM_NAMES.map((name) => [name, stemKey(WORKER_HASH, name)]));
    const job = { jobId, state: "done", stage: "separating", progress: 1, hash: HASH, stems, createdAt: clock, updatedAt: clock };
    await redis.transaction([["SET", jobKey(jobId), JSON.stringify(job)]]);
    expect((await api()(call("GET", [jobId]))).status).toBe(502);
  });

  test("a poll costs one Redis command, and still sees the kill switch", async () => {
    const handle = api();
    const { jobId } = await createJob(handle);
    const command = vi.spyOn(redis, "command");
    const transaction = vi.spyOn(redis, "transaction");
    expect((await handle(call("GET", [jobId]))).status).toBe(200);
    expect(command).toHaveBeenCalledTimes(1);
    expect(transaction).not.toHaveBeenCalled();
    await redis.command(["SET", SEPARATION_PAUSED_KEY, "1"]);
    expect(JSON.parse((await handle(call("GET", [jobId]))).body).error).toBe("paused");
  });

  test("a bad id never reaches Redis", async () => {
    const touched = vi.fn(async () => Promise.reject(new Error("should not be called")));
    const res = await api({ redis: { command: touched, transaction: touched } })(call("GET", ["job:../x"]));
    expect(res.status).toBe(404);
    expect(touched).not.toHaveBeenCalled();
  });

  test("turns away bad ids, unknown jobs and the wrong method", async () => {
    const handle = api();
    expect((await handle(call("GET", ["not-a-job"]))).status).toBe(404);
    expect((await handle(call("GET", ["3b241101-e2bb-4255-8caf-4136c566a962"]))).status).toBe(404);
    expect((await handle(call("POST", ["3b241101-e2bb-4255-8caf-4136c566a962"]))).status).toBe(405);
    expect((await handle(call("GET", []))).status).toBe(405);
  });
});

test("jobsPath splits the route's URL", () => {
  expect(jobsPath("/api/jobs")).toEqual([]);
  expect(jobsPath("/api/jobs/abc/start?x=1")).toEqual(["abc", "start"]);
});
