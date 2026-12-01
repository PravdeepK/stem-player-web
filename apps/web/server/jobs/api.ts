// The separation API behind /api/jobs. Like the feedback relay, the handler is
// plain data in, data out, so the route and the tests drive the same code.
//
//   POST /api/jobs            check the song, then return cached stems or an upload URL
//   POST /api/jobs/:id/start  check the upload landed, then hand it to the worker
//   GET  /api/jobs/:id        the job's status, with stem URLs once it's done
import { randomUUID } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import {
  HASH_PATTERN,
  JOB_ID_PATTERN,
  JOB_TTL_SECONDS,
  MAX_UPLOAD_BYTES,
  MODEL_IDS,
  SEPARATION_PAUSED_KEY,
  STEM_NAMES,
  jobKey,
  stemKey,
  UPLOAD_CONTENT_TYPES,
  UPLOAD_URL_TTL_SECONDS,
  uploadKey,
  type JobStatus,
  type ModelId,
  type SeparateResponse,
  type StemMap,
  type UploadContentType,
} from "@stem-player-web/core";
import { TURNSTILE_ACTION, TURNSTILE_HEADER, type CreateJobResponse, type JobResponse } from "../../lib/stemApi/jobs";
import { allowedOrigins, clientIp, readBody } from "../feedback/relay";
import { MAX_TOKEN_LENGTH, verifyTurnstile } from "../feedback/turnstile";
import { isSeparationPaused, SEPARATION_LIMIT, takeDaily, upstashFromEnv, type Redis } from "../limits";
import { mockJobView, SeparatorError, separatorFromEnv, SeparatorTimeout, type Separator } from "../modal";
import { storageFromEnv, type ObjectInfo, type Storage } from "../r2";
import { memoryRedis } from "./memoryRedis";
import { prefixKeys } from "./prefixRedis";

// Every key a deploy other than production touches in the shared Upstash.
export const PREVIEW_KEY_PREFIX = "preview:";

// The request bodies are a handful of fields.
const MAX_BODY_BYTES = 1024;
// Vercel stops the function at 10 s. Every outside call shares this deadline,
// which leaves time to send an error before that.
const DEADLINE_MS = 8000;
// Cloudflare's always-pass, always-fail and already-spent test secrets.
const TEST_TURNSTILE_SECRET = /^[123]x0+AA$/;
// Fits after the 8 s deadline and still inside Vercel's 10 s.
const PUT_BACK_MS = 1500;
// The worker gets most of the deadline, leaving time to answer the page.
const SEPARATOR_TIMEOUT_MS = 7000;
// When a job counts as dead because nothing has updated its record. A GPU
// container that dies outright writes nothing, so without this the page would
// wait on it until the record expired. Queued jobs wait on whatever runs ahead
// of them on the single GPU, so they get longer. The running cutoff is the
// worker's 300 s timeout plus a minute for encoding and slack.
export const STALE_QUEUED_MS = 15 * 60 * 1000;
export const STALE_RUNNING_MS = 6 * 60 * 1000;
// Long enough to fetch four stems on a slow phone. Only the start of each
// download has to fall inside it.
export const STEM_URL_TTL_SECONDS = 10 * 60;
// What the browser declared when it asked for an upload URL, kept until the job
// starts. GETDEL on it is what lets a job start only once.
export const pendingUploadKey = (jobId: string) => `${jobKey(jobId)}:upload`;
const PENDING_UPLOAD_TTL_SECONDS = 60 * 60;

const MESSAGES = {
  method_not_allowed: "That method isn't allowed here.",
  not_found: "There's no such job.",
  not_configured: "Making stems isn't set up on this deploy.",
  paused: "Making stems is paused right now. Try again later.",
  unsupported_media_type: "Send JSON.",
  payload_too_large: "The request is too large.",
  invalid_json: "The request isn't valid JSON.",
  invalid_field: "The request isn't valid.",
  too_large: `Songs can be up to ${MAX_UPLOAD_BYTES / 1_000_000} MB.`,
  unsupported_type: "That file type isn't supported. Use mp3, wav, flac, m4a or mp4.",
  unsupported_model: "That model isn't available.",
  turnstile_failed: "The bot check didn't pass. Try again.",
  rate_limited: "That's all the songs for today. Try again tomorrow.",
  unavailable: "Can't make stems just now. Try again in a bit.",
  already_started: "That job has already started.",
  not_uploaded: "The song hasn't finished uploading.",
  upload_mismatch: "The uploaded file isn't the one that was declared.",
  separator_error: "The separator didn't take the song. Try again in a bit.",
  internal: "Something went wrong.",
};

export type ErrorCode = keyof typeof MESSAGES;

export interface JobsRequest {
  method?: string;
  // The path after /api/jobs, split on "/".
  path: string[];
  headers: IncomingHttpHeaders;
  body: string;
  tooLarge?: boolean;
  ip: string;
}

export interface JobsResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

type Log = Pick<Console, "log" | "warn" | "error">;

export interface JobsOptions {
  env?: Record<string, string | undefined>;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  log?: Log;
  redis?: Redis | null;
  storage?: Storage;
  // null: production without a usable worker URL and token.
  separator?: Separator | null;
  deadlineMs?: number;
}

function json(status: number, body: object, extraHeaders: Record<string, string> = {}): JobsResponse {
  return {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders },
    body: JSON.stringify(body),
  };
}

function error(status: number, code: ErrorCode, extra: Record<string, unknown> = {}, extraHeaders?: Record<string, string>) {
  return json(status, { ok: false, error: code, message: MESSAGES[code], ...extra }, extraHeaders);
}

function header(headers: IncomingHttpHeaders, name: string) {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

interface PendingUpload {
  size: number;
  contentType: string;
  model: ModelId;
}

function parseJson(text: unknown): unknown {
  if (typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Only Redis has written these, but a record from a worker on another version
// of the shapes should read as broken rather than crash a poll.
function parseJob(text: unknown): JobStatus | null {
  const job = parseJson(text) as Partial<JobStatus> | null;
  if (!job || typeof job !== "object" || typeof job.jobId !== "string" || typeof job.stage !== "string") return null;
  if (job.state !== "running" && job.state !== "done" && job.state !== "failed") return null;
  if (typeof job.progress !== "number" || typeof job.createdAt !== "number" || typeof job.updatedAt !== "number") return null;
  return job as JobStatus;
}

function parsePending(text: unknown): PendingUpload | null {
  const pending = parseJson(text) as Partial<PendingUpload> | null;
  if (!pending || typeof pending.size !== "number" || typeof pending.contentType !== "string") return null;
  if (!MODEL_IDS.includes(pending.model as ModelId)) return null;
  return pending as PendingUpload;
}

/**
 * The declared type, lowercased and without parameters, when it's one songs can
 * be. This is the value signed into the PUT URL, so the page uploads with it.
 */
export function normaliseType(value: unknown): UploadContentType | null {
  if (typeof value !== "string") return null;
  const type = value.split(";")[0].trim().toLowerCase();
  return (UPLOAD_CONTENT_TYPES as readonly string[]).includes(type) ? (type as UploadContentType) : null;
}

type Checked = { ok: true; request: PendingUpload & { hash?: string } } | { ok: false; status: number; code: ErrorCode; field?: string };

function checkCreate(input: unknown): Checked {
  if (!input || typeof input !== "object") return { ok: false, status: 400, code: "invalid_field" };
  const { size, contentType, model, hash } = input as Record<string, unknown>;
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size <= 0) return { ok: false, status: 400, code: "invalid_field", field: "size" };
  if (size > MAX_UPLOAD_BYTES) return { ok: false, status: 413, code: "too_large" };
  const type = normaliseType(contentType);
  if (!type) return { ok: false, status: 415, code: "unsupported_type" };
  if (!MODEL_IDS.includes(model as ModelId)) return { ok: false, status: 400, code: "unsupported_model" };
  if (hash !== undefined && (typeof hash !== "string" || !HASH_PATTERN.test(hash))) return { ok: false, status: 400, code: "invalid_field", field: "hash" };
  return { ok: true, request: { size, contentType: type, model: model as ModelId, hash: hash as string | undefined } };
}

/** A running job whose record hasn't moved for longer than its stage allows. Uploading jobs just expire. */
export function isStale(job: JobStatus, now: number): boolean {
  if (job.state !== "running" || job.stage === "uploading") return false;
  return now - job.updatedAt > (job.stage === "queued" ? STALE_QUEUED_MS : STALE_RUNNING_MS);
}

const reason = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function createJobsApi({
  env = process.env,
  fetch = globalThis.fetch,
  now = Date.now,
  log = console,
  redis: givenRedis,
  storage = storageFromEnv(env, fetch),
  separator: givenSeparator,
  deadlineMs = DEADLINE_MS,
}: JobsOptions = {}) {
  const production = env.VERCEL_ENV === "production";
  // Off Vercel, with no Upstash keys, `next dev` keeps jobs in memory. Any sign
  // of a Vercel environment refuses instead: each instance would get its own
  // empty kill switch and limits.
  const onVercel = Boolean(env.VERCEL || env.VERCEL_ENV);
  const upstash = upstashFromEnv(env, fetch);
  const shared = upstash && !production ? prefixKeys(upstash, PREVIEW_KEY_PREFIX) : upstash;
  const redis = givenRedis !== undefined ? givenRedis : (shared ?? (onVercel ? null : memoryRedis(now)));
  const separator = givenSeparator !== undefined ? givenSeparator : separatorFromEnv(env, fetch);

  // Turnstile's answer has to name the separate action and one of the site's
  // own hostnames, from the same per-environment origin list the feedback
  // relay uses. Cloudflare's test secrets answer with no action and
  // example.com whatever the widget did, so with one of those nothing can be
  // checked, and production refuses to run on one.
  const testTurnstile = TEST_TURNSTILE_SECRET.test(env.TURNSTILE_SECRET_KEY ?? "");
  const siteHostnames = new Set(
    [...allowedOrigins(env.FEEDBACK_ALLOWED_ORIGINS)].filter((origin) => URL.canParse(origin)).map((origin) => new URL(origin).hostname),
  );
  const turnstileExpect = testTurnstile ? undefined : { action: TURNSTILE_ACTION, hostnames: siteHostnames };

  // Production never falls back to the mocks: a half-set-up deploy would hand
  // people the demo song's stems in place of their own.
  const missing = [
    !redis && "UPSTASH_REDIS_REST_URL or UPSTASH_REDIS_REST_TOKEN",
    !env.TURNSTILE_SECRET_KEY && "TURNSTILE_SECRET_KEY",
    production && testTurnstile && "a real TURNSTILE_SECRET_KEY, not Cloudflare's test one",
    !testTurnstile && !siteHostnames.size && "FEEDBACK_ALLOWED_ORIGINS, for the hostnames Turnstile must name",
    production && storage.mock && "R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY or R2_BUCKET",
    (!separator || (production && separator.mock)) && "a usable SEPARATOR_URL and SEPARATOR_TOKEN",
  ].filter(Boolean);

  // Every call checks the kill switch first. It fails closed, so a Redis
  // outage reads as paused.
  // `checkPause: false` is for a caller that reads the kill switch itself.
  async function gate(signal: AbortSignal, { checkPause = true } = {}): Promise<{ db: Redis; worker: Separator } | JobsResponse> {
    if (!redis || !separator || missing.length) {
      log.error(`[jobs] missing ${missing.join("; ")}`);
      return error(500, "not_configured");
    }
    if (checkPause && (await isSeparationPaused(redis, signal))) return error(503, "paused");
    return { db: redis, worker: separator };
  }

  function stemUrls(job: JobStatus & { state: "done" }): StemMap<string> | null {
    if (!HASH_PATTERN.test(job.hash)) return null;
    // Only keys under the job's own hash get signed, whatever the record says.
    if (!STEM_NAMES.every((name) => job.stems?.[name] === stemKey(job.hash, name))) return null;
    return Object.fromEntries(STEM_NAMES.map((name) => [name, storage.downloadUrl(stemKey(job.hash, name), STEM_URL_TTL_SECONDS)])) as StemMap<string>;
  }

  function jobReply(job: JobStatus, status = 200): JobsResponse {
    if (job.state !== "done") return json(status, { ok: true, job } satisfies JobResponse);
    const stems = stemUrls(job);
    if (!stems) {
      log.error(`[jobs] ${job.jobId} is done with stems outside its hash`);
      return error(502, "internal");
    }
    return json(status, { ok: true, job, stems } satisfies JobResponse);
  }

  /**
   * Updates a job's record and keeps its expiry. XX means a record that has
   * already expired stays gone rather than coming back with no TTL at all.
   * False when there was no record to update.
   */
  async function writeJob(db: Redis, job: JobStatus, signal: AbortSignal): Promise<boolean> {
    return (await db.command(["SET", jobKey(job.jobId), JSON.stringify(job), "XX", "KEEPTTL"], signal)) === "OK";
  }

  async function create(req: JobsRequest): Promise<JobsResponse> {
    const signal = AbortSignal.timeout(deadlineMs);
    const gated = await gate(signal);
    if (!("db" in gated)) return gated;
    const { db } = gated;

    // The request is checked before Turnstile and the limits, so a mistake
    // costs no outside calls and none of the visitor's allowance.
    if (!/^application\/json\s*(;|$)/i.test(header(req.headers, "content-type") || "")) return error(415, "unsupported_media_type");
    if (req.tooLarge || Buffer.byteLength(req.body || "") > MAX_BODY_BYTES) return error(413, "payload_too_large");
    const input = parseJson(req.body);
    if (input === null) return error(400, "invalid_json");
    const checked = checkCreate(input);
    if (!checked.ok) return error(checked.status, checked.code, checked.field ? { field: checked.field } : {});
    const { size, contentType, model, hash } = checked.request;

    const token = header(req.headers, TURNSTILE_HEADER) || "";
    if (!token || token.length > MAX_TOKEN_LENGTH) return error(403, "turnstile_failed");
    try {
      const verdict = await verifyTurnstile({ secret: env.TURNSTILE_SECRET_KEY!, token, ip: req.ip, expect: turnstileExpect, fetch, signal });
      if (!verdict.ok) {
        log.warn(`[jobs] turnstile refused: ${verdict.codes.join(", ") || "no reason"}`);
        return error(403, "turnstile_failed");
      }
    } catch (err) {
      log.error("[jobs] turnstile:", reason(err));
      return error(503, "unavailable");
    }

    // Stems that already exist cost nothing to hand out, so a cache hit is
    // looked up before the daily limits and doesn't count against them. The
    // browser's hash only ever reads here; nothing is written under it.
    if (hash) {
      try {
        const found = await Promise.all(STEM_NAMES.map((name) => storage.head(stemKey(hash, name), signal)));
        if (found.every((info) => info !== null)) {
          const stems = Object.fromEntries(STEM_NAMES.map((name) => [name, storage.downloadUrl(stemKey(hash, name), STEM_URL_TTL_SECONDS)]));
          log.log("[jobs] cache hit from the browser's hash");
          return json(200, { ok: true, cached: true, stems: stems as StemMap<string> } satisfies CreateJobResponse);
        }
      } catch (err) {
        log.error("[jobs] cache lookup:", reason(err));
        return error(503, "unavailable");
      }
    }

    try {
      const take = await takeDaily(db, SEPARATION_LIMIT, req.ip, { now: now(), signal });
      if (!take.ok) return error(429, "rate_limited", { retryAfter: take.retryAfter }, { "Retry-After": String(take.retryAfter) });

      const jobId = randomUUID();
      const at = now();
      const job: JobStatus = { jobId, state: "running", stage: "uploading", progress: 0, hash: null, createdAt: at, updatedAt: at };
      const pending: PendingUpload = { size, contentType, model };
      // NX so a repeated id could never overwrite a live job's record.
      const [created] = await db.transaction(
        [
          ["SET", jobKey(jobId), JSON.stringify(job), "EX", JOB_TTL_SECONDS, "NX"],
          ["SET", pendingUploadKey(jobId), JSON.stringify(pending), "EX", PENDING_UPLOAD_TTL_SECONDS, "NX"],
        ],
        signal,
      );
      if (created !== "OK") throw new Error(`job ${jobId} already exists`);
      const uploadUrl = storage.uploadUrl(uploadKey(jobId), size, contentType, UPLOAD_URL_TTL_SECONDS);
      log.log(`[jobs] created ${jobId}`);
      return json(201, { ok: true, cached: false, jobId, uploadUrl, contentType } satisfies CreateJobResponse);
    } catch (err) {
      log.error("[jobs] create:", reason(err));
      return error(503, "unavailable");
    }
  }

  async function start(jobId: string): Promise<JobsResponse> {
    const signal = AbortSignal.timeout(deadlineMs);
    const gated = await gate(signal);
    if (!("db" in gated)) return gated;
    const { db, worker } = gated;

    let job: JobStatus | null;
    let pending: PendingUpload | null;
    try {
      pending = parsePending(await db.command(["GETDEL", pendingUploadKey(jobId)], signal));
      job = parseJob(await db.command(["GET", jobKey(jobId)], signal));
    } catch (err) {
      log.error("[jobs] start:", reason(err));
      return error(503, "unavailable");
    }
    if (!job) return error(404, "not_found");
    if (!pending) return error(409, "already_started");

    // Until the worker is called, anything that goes wrong puts the claim back
    // so the page can try again. It gets its own short deadline, since the
    // usual reason to be here is the request's deadline having run out.
    const putBack = () =>
      db
        .command(["SET", pendingUploadKey(jobId), JSON.stringify(pending), "EX", PENDING_UPLOAD_TTL_SECONDS], AbortSignal.timeout(PUT_BACK_MS))
        .catch((err) => log.error(`[jobs] couldn't put ${jobId}'s upload claim back:`, reason(err)));

    // The mock bucket holds nothing, so the declaration stands in for it.
    let upload: ObjectInfo | null;
    try {
      upload = storage.mock ? pending : await storage.head(uploadKey(jobId), signal);
    } catch (err) {
      log.error("[jobs] upload check:", reason(err));
      await putBack();
      return error(503, "unavailable");
    }
    if (!upload) {
      await putBack();
      return error(409, "not_uploaded");
    }
    // The PUT URL already pins the size and type, so this only trips if that
    // check ever stops working. The job is left to expire.
    if (upload.size !== pending.size || upload.size > MAX_UPLOAD_BYTES || normaliseType(upload.contentType) !== pending.contentType) {
      log.warn(`[jobs] ${jobId} uploaded ${upload.size} bytes of ${upload.contentType} after declaring ${pending.size} of ${pending.contentType}`);
      return error(400, "upload_mismatch");
    }

    const queued: JobStatus = { ...job, state: "running", stage: "queued", progress: 0, updatedAt: now() };
    try {
      // The record expired after it was read, so the claim is left spent.
      if (!(await writeJob(db, queued, signal))) return error(404, "not_found");
    } catch (err) {
      log.error("[jobs] queue:", reason(err));
      await putBack();
      return error(503, "unavailable");
    }

    let reply: SeparateResponse;
    try {
      const separatorSignal = AbortSignal.any([signal, AbortSignal.timeout(SEPARATOR_TIMEOUT_MS)]);
      reply = await worker.start({ jobId, uploadKey: uploadKey(jobId), model: pending.model }, separatorSignal);
    } catch (err) {
      if (err instanceof SeparatorTimeout) {
        // The worker hashes the whole upload before it answers, which can take
        // longer than this function may run. It writes the job record itself
        // from here, so the page keeps polling, and the stale-job cutoff
        // catches a job the worker never picked up.
        log.warn(`[jobs] separator slow to answer for ${jobId}, leaving it to the worker`);
        return jobReply(queued);
      }
      // Any other error means the worker may not have been able to write the
      // record. If it did get the job, its own writes replace this one. A 401
      // or 400 means the API and worker disagree (the token, or the request's
      // shape), which no retry fixes, so it's internal whatever the body says.
      const status = err instanceof SeparatorError ? err.status : null;
      // 409: the worker has already finished this job and its record says
      // how. That record stands, so it's read back rather than written.
      if (status === 409) {
        try {
          const current = parseJob(await db.command(["GET", jobKey(jobId)], signal));
          return current ? jobReply(current) : error(404, "not_found");
        } catch (e) {
          log.error("[jobs] couldn't read a finished job back:", reason(e));
          return error(503, "unavailable");
        }
      }
      const code = err instanceof SeparatorError && status !== 401 && status !== 400 ? err.code : "internal";
      log.error(`[jobs] separator${status ? ` answered ${status}` : ""}:`, reason(err));
      await settle(db, { ...queued, state: "failed", code, updatedAt: now() }, signal).catch((e) =>
        log.error("[jobs] couldn't mark the job failed:", reason(e)),
      );
      // The worker answers 503 when its own kill switch is on.
      return status === 503 ? error(503, "paused") : error(502, "separator_error");
    }
    if (reply.ok && !reply.cached) {
      // The worker owns the record from here, so nothing more is written.
      log.log(`[jobs] started ${jobId}`);
      return jobReply(queued);
    }
    const settled: JobStatus = reply.ok
      ? { ...queued, state: "done", stage: "separating", progress: 1, hash: reply.hash, stems: reply.stems, updatedAt: now() }
      : { ...queued, state: "failed", code: reply.code, updatedAt: now() };
    if (reply.ok) log.log(`[jobs] ${jobId} matched cached stems`);
    else log.warn(`[jobs] worker refused ${jobId}: ${reply.code} ${reply.message}`);
    let standing: JobStatus | null;
    try {
      standing = await settle(db, settled, signal);
    } catch (err) {
      log.error("[jobs] couldn't save the worker's answer:", reason(err));
      return error(503, "unavailable");
    }
    return standing ? jobReply(standing) : error(404, "not_found");
  }

  /**
   * Writes a done or failed record, unless the job has already finished. The
   * worker writes its own outcome, and a finished record is never rewritten,
   * so the one already there wins. Returns the record that stands, or null
   * when there's no record at all.
   */
  async function settle(db: Redis, job: JobStatus, signal: AbortSignal): Promise<JobStatus | null> {
    const current = parseJob(await db.command(["GET", jobKey(job.jobId)], signal));
    if (!current) return null;
    if (current.state !== "running") return current;
    return (await writeJob(db, job, signal)) ? job : null;
  }

  async function status(jobId: string): Promise<JobsResponse> {
    const signal = AbortSignal.timeout(deadlineMs);
    // A page polls this every 2 s, so the job and the kill switch come back in
    // one command. Upstash bills per command, and EXISTS then GET would double
    // what every poll costs. A Redis error fails closed, like the kill switch.
    const gated = await gate(signal, { checkPause: false });
    if (!("db" in gated)) return gated;
    let job: JobStatus | null;
    try {
      const reply = await gated.db.command(["MGET", jobKey(jobId), SEPARATION_PAUSED_KEY], signal);
      if (!Array.isArray(reply) || reply.length !== 2) throw new Error(`MGET gave ${JSON.stringify(reply)}`);
      if (reply[1] !== null) return error(503, "paused");
      job = parseJob(reply[0]);
    } catch (err) {
      log.error("[jobs] status:", reason(err));
      return error(503, "unavailable");
    }
    if (!job) return error(404, "not_found");
    const view = gated.worker.mock ? mockJobView(job, now()) : job;
    return jobReply(isStale(view, now()) ? { ...view, state: "failed", code: "timeout" } : view);
  }

  return async function handle(req: JobsRequest): Promise<JobsResponse> {
    const [id, action, ...rest] = req.path;
    if (rest.length || (id !== undefined && !JOB_ID_PATTERN.test(id)) || (action !== undefined && action !== "start")) {
      return error(404, "not_found");
    }
    const allow = id === undefined || action ? "POST" : "GET";
    if (req.method !== allow) return error(405, "method_not_allowed", {}, { Allow: allow });
    if (id === undefined) return create(req);
    return action ? start(id) : status(id);
  };
}

/** The path segments after /api/jobs in a request URL. */
export function jobsPath(url: string | undefined): string[] {
  const { pathname } = new URL(url || "/", "http://localhost");
  return pathname.replace(/^\/api\/jobs\/?/, "").split("/").filter(Boolean);
}

/** The handler as a Node (req, res) function, the shape a Next API route exports. */
export function nodeJobsHandler(handle: (req: JobsRequest) => Promise<JobsResponse>, { trustProxy = false } = {}) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    let result: JobsResponse;
    try {
      const { body, tooLarge } = req.method === "POST" ? await readBody(req, MAX_BODY_BYTES) : { body: "", tooLarge: false };
      result = await handle({ method: req.method, path: jobsPath(req.url), headers: req.headers, body, tooLarge, ip: clientIp(req, trustProxy) });
    } catch (err) {
      console.error("[jobs] unexpected:", err);
      result = error(500, "internal");
    }
    res.statusCode = result.status;
    for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
    res.end(result.body);
  };
}
