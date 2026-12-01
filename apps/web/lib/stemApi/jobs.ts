import type { JobStatus, ModelId, StemMap } from "@stem-player-web/core";

// What the page and /api/jobs send each other. Only JSON goes this way; the
// song and its stems go straight between the browser and the bucket.

export const JOBS_URL = "/api/jobs";
export const TURNSTILE_HEADER = "x-turnstile-token";
// The action the page's Turnstile widget sets for a separation, so a token
// solved for the feedback form doesn't pass here.
export const TURNSTILE_ACTION = "separate";

export interface CreateJobRequest {
  size: number;
  contentType: string;
  model: ModelId;
  // The browser's own hash of the song. It can only find stems that already
  // exist; the cache is written under the worker's hash.
  hash?: string;
}

// `stems` are short-lived GET URLs. A null `uploadUrl` means there's no bucket
// behind this deploy and the upload is skipped. `contentType` is the declared
// type as the API normalised and signed it, so the upload has to send it.
export type CreateJobResponse =
  | { ok: true; cached: true; stems: StemMap<string> }
  | { ok: true; cached: false; jobId: string; uploadUrl: string | null; contentType: string };

// From both GET /api/jobs/:id and POST /api/jobs/:id/start. `stems` is there
// once the job is done.
export interface JobResponse {
  ok: true;
  job: JobStatus;
  stems?: StemMap<string>;
}

export interface JobsError {
  ok: false;
  error: string;
  message: string;
  retryAfter?: number;
}
