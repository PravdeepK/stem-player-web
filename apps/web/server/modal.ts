// The call that starts a separation on the GPU worker, and the stand-in that
// every deploy except production uses, so previews and local runs can't spend
// GPU time.
import { createHash } from "node:crypto";
import {
  HASH_LENGTH,
  HASH_PATTERN,
  STEM_NAMES,
  stemKey,
  type JobStatus,
  type SeparateRequest,
  type SeparateResponse,
  type SeparationErrorCode,
  type StemMap,
} from "@stem-player-web/core";
import { separatorFromEnv as separatorTarget } from "./limits";

export interface Separator {
  mock: boolean;
  start(request: SeparateRequest, signal?: AbortSignal): Promise<SeparateResponse>;
}

// `status` is the worker's HTTP status, or null when it couldn't be reached.
// `code` is the one its body gave, when it gave a valid one.
export class SeparatorError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly code: SeparationErrorCode = "internal",
  ) {
    super(message);
  }
}

// The worker didn't answer in time. It may well have the job: it hashes the
// whole upload before it replies, and writes the job record itself.
export class SeparatorTimeout extends Error {}

const isAbort = (err: unknown) => err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError");

const ERROR_CODES: readonly SeparationErrorCode[] = ["too_long", "decode", "model", "write", "timeout", "internal"];

/**
 * The worker's reply, or null when it isn't one. Cached stems have to sit under
 * the worker's own hash, so a confused reply can't point a job at another
 * song's keys.
 */
export function parseSeparateResponse(body: unknown): SeparateResponse | null {
  if (!body || typeof body !== "object") return null;
  const reply = body as Record<string, unknown>;
  if (reply.ok === false) {
    const { code, message } = reply;
    if (!ERROR_CODES.includes(code as SeparationErrorCode)) return null;
    return { ok: false, code: code as SeparationErrorCode, message: typeof message === "string" ? message : "" };
  }
  if (reply.ok !== true || typeof reply.hash !== "string" || !HASH_PATTERN.test(reply.hash)) return null;
  const hash = reply.hash;
  if (reply.cached === false) return { ok: true, hash, cached: false };
  if (reply.cached !== true || !reply.stems || typeof reply.stems !== "object") return null;
  const stems = reply.stems as Record<string, unknown>;
  if (!STEM_NAMES.every((name) => stems[name] === stemKey(hash, name))) return null;
  return { ok: true, hash, cached: true, stems: stemKeys(hash) };
}

const stemKeys = (hash: string) => Object.fromEntries(STEM_NAMES.map((name) => [name, stemKey(hash, name)])) as StemMap<string>;

export interface ModalConfig {
  url: string;
  token: string;
  // Modal's proxy auth, checked before a request reaches the endpoint at all.
  proxyKey: string;
  proxySecret: string;
  fetch?: typeof globalThis.fetch;
}

export function modalSeparator({ url, token, proxyKey, proxySecret, fetch = globalThis.fetch }: ModalConfig): Separator {
  return {
    mock: false,
    async start(request, signal) {
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          // The shared secret has its own header, since Modal's proxy auth
          // reads Authorization too. No Authorization header is sent.
          headers: {
            "Modal-Key": proxyKey,
            "Modal-Secret": proxySecret,
            "X-Separator-Token": token,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(request),
          signal,
        });
      } catch (err) {
        if (isAbort(err)) throw new SeparatorTimeout("separator didn't answer in time");
        throw new SeparatorError(`separator unreachable: ${err instanceof Error ? err.message : err}`);
      }
      // The deadline can land after the headers but before the body. The worker
      // may have started the job by then, so that's a timeout, not a failure.
      let body: unknown = null;
      try {
        body = await res.json();
      } catch (err) {
        if (isAbort(err)) throw new SeparatorTimeout("separator's reply was cut off by the deadline");
      }
      // The status decides. The worker sends every real answer, refusals like
      // too_long included, with a 200. Anything else (a bad token, its kill
      // switch, R2 or Redis down) is an error, even when the body is shaped
      // like a SeparateResponse, and the body only lends it a code.
      const reply = parseSeparateResponse(body);
      if (res.status === 200 && reply) return reply;
      const code = reply && !reply.ok ? reply.code : "internal";
      throw new SeparatorError(`separator answered ${res.status}${reply ? "" : " without a usable reply"}`, res.status, code);
    },
  };
}

// How long each stage of a mock job lasts, in milliseconds. Long enough to
// watch the progress bar move, short enough not to wait on it.
const MOCK_QUEUED_MS = 2000;
const MOCK_STARTING_MS = 3000;
const MOCK_SEPARATING_MS = 15000;

/** A made-up worker hash, stable for a job so every poll agrees. */
export const mockHash = (jobId: string) => createHash("sha256").update(jobId).digest("hex").slice(0, HASH_LENGTH);

export const mockSeparator: Separator = {
  mock: true,
  async start({ jobId }) {
    return { ok: true, hash: mockHash(jobId), cached: false };
  },
};

/**
 * What a job started against the mock looks like at `now`. The mock can't run
 * anything in the background between polls, so a job stays "queued" in Redis
 * and its later stages are worked out from when it was queued.
 */
export function mockJobView(job: JobStatus, now: number): JobStatus {
  if (job.state !== "running" || job.stage !== "queued") return job;
  const elapsed = now - job.updatedAt;
  const hash = mockHash(job.jobId);
  if (elapsed < MOCK_QUEUED_MS) return job;
  if (elapsed < MOCK_QUEUED_MS + MOCK_STARTING_MS) {
    return { ...job, stage: "starting", progress: (elapsed - MOCK_QUEUED_MS) / MOCK_STARTING_MS, hash, updatedAt: now };
  }
  const separating = elapsed - MOCK_QUEUED_MS - MOCK_STARTING_MS;
  if (separating < MOCK_SEPARATING_MS) {
    return { ...job, stage: "separating", progress: separating / MOCK_SEPARATING_MS, hash, updatedAt: now };
  }
  return { ...job, state: "done", stage: "separating", progress: 1, hash, stems: stemKeys(hash), updatedAt: now };
}

/**
 * The mock anywhere but production, the real worker in production, and null
 * when production's settings are missing or unsafe. Null is a refusal, never a
 * reason to use the mock.
 */
export function separatorFromEnv(env: Record<string, string | undefined>, fetch?: typeof globalThis.fetch): Separator | null {
  const target = separatorTarget(env);
  if (!target) return null;
  return target.mock ? mockSeparator : modalSeparator({ ...target, fetch });
}
