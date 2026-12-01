import {
  HASH_LENGTH,
  MAX_SONG_SECONDS,
  MAX_UPLOAD_BYTES,
  STEM_NAMES,
  UPLOAD_CONTENT_TYPES,
  type CacheEntry,
  type JobStatus,
  type ModelId,
  type Result,
  type SeparationErrorCode,
  type Stage,
  type StemMap,
  type UploadContentType,
  type UploadExtension,
} from "@stem-player-web/core";
import { idFor } from "./cache";
import { JOBS_URL, TURNSTILE_HEADER, type CreateJobRequest, type CreateJobResponse, type JobResponse, type JobsError } from "./jobs";
import { saveToCache } from "./opfs";

// Making stems on the server: ask whether the song is already cached, upload it
// straight to the bucket, start the job, then poll until the stems are ready.
// The stages are the desktop's, minus its engine and model downloads.

// The same pace as the desktop's progress lines, and about 30 calls for a
// typical one-minute job.
export const POLL_MS = 2000;
// A backstop. The API reports a job as timed out after 15 minutes queued or 6
// minutes running without an update, so this only trips if that never comes.
const MAX_WAIT_MS = 22 * 60 * 1000;
// A dropped poll on a phone's flaky connection shouldn't lose a job that's
// still running.
const MAX_POLL_FAILURES = 3;

// The type to declare when the browser gave none, or one the API wouldn't take.
const EXTENSION_TYPES: Record<UploadExtension, UploadContentType> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  flac: "audio/flac",
  m4a: "audio/mp4",
  mp4: "video/mp4",
};

const ERROR_MESSAGES: Record<SeparationErrorCode, string> = {
  too_long: `Songs can be up to ${MAX_SONG_SECONDS / 60} minutes long.`,
  decode: "That file couldn't be read as audio.",
  model: "The separator couldn't load its model. Try again later.",
  write: "The stems couldn't be saved. Try again.",
  timeout: "Separating took too long.",
  internal: "Something went wrong while separating.",
};

const UNREACHABLE = "Couldn't reach the server. Check your connection and try again.";

export interface SeparateDeps {
  fetch: typeof globalThis.fetch;
  upload(url: string, file: File, contentType: string, onProgress: (value: number) => void): Promise<void>;
  // null when the browser can't tell.
  songSeconds(file: File): Promise<number | null>;
  // null where crypto.subtle is missing (an insecure origin).
  cacheId(file: File, model: ModelId): Promise<string | null>;
  save(id: string, title: string, model: ModelId, stems: StemMap<Blob>): Promise<CacheEntry>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

class SeparateError extends Error {}

const titleOf = (name: string) => name.replace(/\.[^.]+$/, "") || name;
const extensionOf = (name: string) => (/\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? "") as UploadExtension;

/**
 * What to declare for the song: the browser's own type when the API takes it,
 * since browsers disagree (audio/x-m4a, audio/x-wav), or else one from the
 * extension, which covers an empty File.type. Undefined for a file that isn't
 * an mp3, wav, flac, m4a or mp4.
 */
export function contentTypeOf(file: Pick<File, "name" | "type">): UploadContentType | undefined {
  const fromExtension = EXTENSION_TYPES[extensionOf(file.name)];
  if (!fromExtension) return undefined;
  const own = file.type.toLowerCase();
  return (UPLOAD_CONTENT_TYPES as readonly string[]).includes(own) ? (own as UploadContentType) : fromExtension;
}

/**
 * The checks that need none of the file's bytes, or null when it passes. They
 * come first, so a 4 GB video picked by mistake is turned away by its size
 * rather than read into memory.
 */
export function checkFile(file: Pick<File, "name" | "type" | "size">): string | null {
  if (!contentTypeOf(file)) return "That file type isn't supported. Use mp3, wav, flac, m4a or mp4.";
  if (file.size === 0) return "That file is empty.";
  if (file.size > MAX_UPLOAD_BYTES) return `Songs can be up to ${MAX_UPLOAD_BYTES / 1_000_000} MB.`;
  return null;
}

export function createSeparate(deps: SeparateDeps) {
  const stageHandlers = new Set<(stage: Stage) => void>();
  const progressHandlers = new Set<(value: number) => void>();
  let currentStage: Stage | null = null;

  function setStage(stage: Stage) {
    if (stage === currentStage) return;
    currentStage = stage;
    for (const handler of stageHandlers) handler(stage);
  }

  function setProgress(value: number) {
    for (const handler of progressHandlers) handler(value);
  }

  async function request<T>(url: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await deps.fetch(url, { cache: "no-store", ...init });
    } catch (err) {
      console.error("[separate]", url, err);
      throw new SeparateError(UNREACHABLE);
    }
    const body = (await res.json().catch(() => null)) as (T & { ok: true }) | JobsError | null;
    if (!body) throw new SeparateError(`The server answered ${res.status}.`);
    if (!body.ok) throw new SeparateError(body.message);
    return body;
  }

  // Polls until the job is done or failed, passing its stage and progress on.
  async function follow(jobId: string, first: JobResponse): Promise<{ stems: StemMap<string>; hash: string }> {
    const giveUpAt = deps.now() + MAX_WAIT_MS;
    let reply = first;
    for (;;) {
      const { job } = reply;
      if (job.state === "failed") throw new SeparateError(ERROR_MESSAGES[job.code] ?? ERROR_MESSAGES.internal);
      setStage(job.stage);
      setProgress(job.progress);
      if (job.state === "done") {
        if (!reply.stems) throw new SeparateError(ERROR_MESSAGES.internal);
        return { stems: reply.stems, hash: job.hash };
      }
      if (deps.now() > giveUpAt) throw new SeparateError(ERROR_MESSAGES.timeout);
      reply = await poll(jobId, job);
    }
  }

  async function poll(jobId: string, last: JobStatus): Promise<JobResponse> {
    for (let failures = 0; ; ) {
      await deps.sleep(POLL_MS);
      try {
        return await request<JobResponse>(`${JOBS_URL}/${jobId}`);
      } catch (err) {
        if (!(err instanceof SeparateError) || err.message !== UNREACHABLE || ++failures >= MAX_POLL_FAILURES) throw err;
        console.warn(`[separate] poll failed while ${last.stage}, trying again`);
      }
    }
  }

  async function download(stems: StemMap<string>): Promise<StemMap<Blob>> {
    const blobs = await Promise.all(
      STEM_NAMES.map(async (name) => {
        let res: Response;
        try {
          res = await deps.fetch(new URL(stems[name], globalThis.location?.href));
        } catch (err) {
          console.error("[separate] stem download:", err);
          throw new SeparateError(UNREACHABLE);
        }
        if (!res.ok) throw new SeparateError(`Couldn't download the ${name} stem (${res.status}).`);
        return res.blob();
      }),
    );
    return Object.fromEntries(STEM_NAMES.map((name, i) => [name, blobs[i]])) as StemMap<Blob>;
  }

  async function separate(file: File, model: ModelId, turnstileToken: string): Promise<Result<{ entry: CacheEntry }>> {
    const problem = checkFile(file);
    if (problem) return { ok: false, message: problem };
    const contentType = contentTypeOf(file)!;
    // A length that can't be read lets the song through; the worker checks it.
    let seconds: number | null = null;
    try {
      seconds = await deps.songSeconds(file);
    } catch (err) {
      console.warn("[separate] couldn't read the song's length:", err);
    }
    if (seconds !== null && seconds > MAX_SONG_SECONDS) return { ok: false, message: ERROR_MESSAGES.too_long };

    currentStage = null;
    setStage("uploading");
    setProgress(0);
    try {
      const clientId = await deps.cacheId(file, model);
      const body: CreateJobRequest = { size: file.size, contentType, model, ...(clientId && { hash: clientId.slice(0, HASH_LENGTH) }) };
      const created = await request<CreateJobResponse>(JOBS_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", [TURNSTILE_HEADER]: turnstileToken },
        body: JSON.stringify(body),
      });

      let stems: StemMap<string>;
      let workerHash: string | null = null;
      if (created.cached) {
        stems = created.stems;
      } else {
        // A deploy with no bucket behind it has nowhere to put the song.
        if (created.uploadUrl) {
          try {
            // The type as the API signed it, which may be normalised from ours.
            await deps.upload(created.uploadUrl, file, created.contentType, setProgress);
          } catch (err) {
            console.error("[separate] upload:", err);
            throw new SeparateError("The upload didn't finish. Try again.");
          }
        }
        setProgress(1);
        const started = await request<JobResponse>(`${JOBS_URL}/${created.jobId}/start`, { method: "POST" });
        ({ stems, hash: workerHash } = await follow(created.jobId, started));
      }

      const blobs = await download(stems);
      // The worker hashes the same bytes the same way, so its hash names the
      // same cache entry when this browser couldn't hash the song itself.
      const id = clientId ?? (workerHash && `${workerHash}-${model}`);
      if (!id) throw new SeparateError(ERROR_MESSAGES.internal);
      return { ok: true, entry: await deps.save(id, titleOf(file.name), model, blobs) };
    } catch (err) {
      if (err instanceof SeparateError) return { ok: false, message: err.message };
      console.error("[separate]", err);
      return { ok: false, message: ERROR_MESSAGES.internal };
    }
  }

  return {
    separate,
    onStage(handler: (stage: Stage) => void) {
      stageHandlers.add(handler);
      return () => void stageHandlers.delete(handler);
    },
    onProgress(handler: (value: number) => void) {
      progressHandlers.add(handler);
      return () => void progressHandlers.delete(handler);
    },
  };
}

// What the page itself uses; the tests hand createSeparate stand-ins for these.

// fetch can't report upload progress, XHR can.
function xhrUpload(url: string, file: File, contentType: string, onProgress: (value: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    // Has to match the type signed into the URL.
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`the bucket answered ${xhr.status}`)));
    xhr.onerror = () => reject(new Error("the upload was cut off"));
    xhr.send(file);
  });
}

// An <audio> element on an object URL reads only as much of the file as it
// needs for the header, for every type here. core's probeSeconds wants the
// whole file in memory (it trusts the bytes present for a WAV's length, and an
// MP4's moov can sit at the end), so it isn't used for songs this size.
function readSongSeconds(file: File): Promise<number | null> {
  return new Promise((resolve) => {
    const audio = document.createElement("audio");
    const url = URL.createObjectURL(file);
    const finish = (seconds: number | null) => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      audio.removeAttribute("src");
      resolve(seconds);
    };
    const timer = setTimeout(() => finish(null), 5000);
    audio.preload = "metadata";
    audio.onloadedmetadata = () => finish(Number.isFinite(audio.duration) ? audio.duration : null);
    audio.onerror = () => finish(null);
    audio.src = url;
  });
}

async function browserCacheId(file: File, model: ModelId): Promise<string | null> {
  if (!globalThis.crypto?.subtle) return null;
  return idFor(file, model);
}

export const { separate, onStage, onProgress } = createSeparate({
  fetch: (...args) => globalThis.fetch(...args),
  upload: xhrUpload,
  songSeconds: readSongSeconds,
  cacheId: browserCacheId,
  save: saveToCache,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
});
