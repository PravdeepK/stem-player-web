import {
  DAILY_COUNTER_TTL_SECONDS,
  SEPARATION_PAUSED_KEY,
  feedbackPerIpKey,
  feedbackTodayKey,
  separationsPerIpKey,
  separationsTodayKey,
} from "@stem-player-web/core";

// Daily caps, counted in Upstash Redis so every function instance shares them.
// The desktop relay counted in memory, which reset on every cold start.
// Each cap is a fixed UTC day: one counter per IP and one for everybody, both
// keyed by the date so a new day starts from zero without anything resetting.

export interface DailyLimit {
  perIp: number;
  overall: number;
  ipKey(day: string, ip: string): string;
  dayKey(day: string): string;
}

export const FEEDBACK_LIMIT: DailyLimit = {
  perIp: 5,
  overall: 30,
  ipKey: feedbackPerIpKey,
  dayKey: feedbackTodayKey,
};

// Every separation can start a GPU job. 50 a day for a month is about 1,500
// jobs, which has to fit inside Modal's monthly credit.
export const SEPARATION_LIMIT: DailyLimit = {
  perIp: 3,
  overall: 50,
  ipKey: separationsPerIpKey,
  dayKey: separationsTodayKey,
};

export type LimitResult = { ok: true } | { ok: false; retryAfter: number };

export type RedisCommand = (string | number)[];

export interface Redis {
  /** Runs one command and resolves to its result. */
  command(command: RedisCommand, signal?: AbortSignal): Promise<unknown>;
  /** Runs the commands as one MULTI/EXEC transaction and resolves to their results. */
  transaction(commands: RedisCommand[], signal?: AbortSignal): Promise<unknown[]>;
}

export class RedisError extends Error {}

// Enough for Upstash's one-line errors, such as "ERR max requests limit
// exceeded" once the free commands run out. A proxy's HTML error page past
// this point isn't worth reading into memory.
const MAX_ERROR_BYTES = 1024;

/** The `error` from an Upstash failure reply, or the start of whatever came back instead. */
async function errorText(res: Response) {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < MAX_ERROR_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } catch {
    // The status already says it failed; the body was only for the log line.
  } finally {
    reader.cancel().catch(() => {});
  }
  const text = Buffer.concat(chunks).subarray(0, MAX_ERROR_BYTES).toString("utf8").trim();
  try {
    const body = JSON.parse(text);
    if (body && typeof body.error === "string") return body.error;
  } catch {
    // Not JSON, so the raw text is the best there is.
  }
  return text.replace(/\s+/g, " ").slice(0, 200);
}

/** Upstash's REST API, which is a fetch away and needs no connection pool. */
export function upstash({ url, token, fetch = globalThis.fetch }: { url: string; token: string; fetch?: typeof globalThis.fetch }): Redis {
  const base = url.replace(/\/+$/, "");

  async function post(path: string, payload: unknown, signal?: AbortSignal) {
    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      });
    } catch (err) {
      throw new RedisError(`Upstash unreachable: ${err instanceof Error ? err.message : err}`);
    }
    if (!res.ok) {
      const reason = await errorText(res);
      throw new RedisError(`Upstash answered ${res.status}${reason ? `: ${reason}` : ""}`);
    }
    return res.json().catch(() => null);
  }

  return {
    // Upstash bills MULTI and EXEC as commands of their own, so a lone read
    // that skips the transaction costs one command instead of three.
    async command(command, signal) {
      const body = await post("", command, signal);
      if (body && typeof body.error === "string") throw new RedisError(`${command[0]} failed: ${body.error}`);
      if (!body || typeof body !== "object" || !("result" in body)) throw new RedisError("Upstash sent an unexpected reply");
      return body.result;
    },
    async transaction(commands, signal) {
      const body = await post("/multi-exec", commands, signal);
      if (!Array.isArray(body) || body.length !== commands.length) throw new RedisError("Upstash sent an unexpected reply");
      return body.map((entry, i) => {
        if (entry && typeof entry.error === "string") throw new RedisError(`${commands[i][0]} failed: ${entry.error}`);
        return entry?.result;
      });
    },
  };
}

/** The Upstash client from env, or null when either variable is missing. */
export function upstashFromEnv(env: Record<string, string | undefined>, fetch?: typeof globalThis.fetch): Redis | null {
  const { UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: token } = env;
  return url && token ? upstash({ url, token, fetch }) : null;
}

/** YYYY-MM-DD in UTC, the shape the daily keys take. */
export function utcDay(now: number) {
  return new Date(now).toISOString().slice(0, 10);
}

function secondsUntilNextUtcDay(now: number) {
  const next = new Date(now);
  next.setUTCHours(24, 0, 0, 0);
  return Math.max(1, Math.ceil((next.getTime() - now) / 1000));
}

async function count(redis: Redis, key: string, signal?: AbortSignal) {
  // One transaction, so a counter never exists without its expiry. EXPIRE on
  // every hit is harmless: the date in the key already ends the window.
  const [value] = await redis.transaction([["INCR", key], ["EXPIRE", key, DAILY_COUNTER_TTL_SECONDS]], signal);
  if (typeof value !== "number") throw new RedisError(`INCR ${key} gave ${JSON.stringify(value)}`);
  return value;
}

/**
 * Count one request against a daily limit. The IP's own counter goes first,
 * and a request it turns away never reaches the shared one, so a single
 * caller can't use up everybody's allowance.
 */
export async function takeDaily(redis: Redis, limit: DailyLimit, ip: string, { now = Date.now(), signal }: { now?: number; signal?: AbortSignal } = {}): Promise<LimitResult> {
  const day = utcDay(now);
  if ((await count(redis, limit.ipKey(day, ip), signal)) > limit.perIp) return { ok: false, retryAfter: secondsUntilNextUtcDay(now) };
  if ((await count(redis, limit.dayKey(day), signal)) > limit.overall) return { ok: false, retryAfter: secondsUntilNextUtcDay(now) };
  return { ok: true };
}

/**
 * Whether separation is switched off. Any value under SEPARATION_PAUSED_KEY
 * pauses it, so `SET separation:paused 1` in the Upstash console stops new
 * jobs on the next request, with no redeploy.
 *
 * When Redis can't answer, this says paused. The daily caps live in the same
 * Redis, so a job started now couldn't be counted, and turning someone away
 * costs nothing while an uncounted GPU job costs money. Running out of
 * Upstash's free commands lands here too, which stops separation until the
 * month rolls over rather than billing for more.
 */
export async function isSeparationPaused(redis: Redis, signal?: AbortSignal): Promise<boolean> {
  let reply: unknown;
  try {
    reply = await redis.command(["EXISTS", SEPARATION_PAUSED_KEY], signal);
  } catch (err) {
    console.error("[limits] can't read the kill switch, so separation counts as paused:", err instanceof Error ? err.message : err);
    return true;
  }
  return reply !== 0;
}

// Long enough that guessing it is hopeless. `openssl rand -hex 32` gives 64.
export const MIN_SEPARATOR_TOKEN_LENGTH = 32;

export type SeparatorTarget = { mock: true } | { mock: false; url: string; token: string; proxyKey: string; proxySecret: string };

/**
 * Where separation jobs go. Only a production deploy gets the real worker.
 * Previews, `vercel dev` and plain `next dev` always get the mock, even if
 * SEPARATOR_URL leaks into their env, because their code hasn't been merged
 * yet and the worker spends real money.
 *
 * The endpoint also sits behind Modal's proxy auth, so production needs the
 * proxy key and secret Modal issued, sent as Modal-Key and Modal-Secret.
 *
 * Null means production is missing its settings, or they're unsafe: no
 * token, a short token, no proxy key or secret, or a URL that isn't https.
 * That's a refusal, not a reason to use the mock, which would hand real
 * visitors fake stems.
 */
export function separatorFromEnv(env: Record<string, string | undefined>): SeparatorTarget | null {
  if (env.VERCEL_ENV !== "production") return { mock: true };
  const { SEPARATOR_URL: url, SEPARATOR_TOKEN: token } = env;
  const proxyKey = env.SEPARATOR_PROXY_KEY?.trim();
  const proxySecret = env.SEPARATOR_PROXY_SECRET?.trim();
  if (!url || !token || token.length < MIN_SEPARATOR_TOKEN_LENGTH) return null;
  if (!proxyKey || !proxySecret) return null;
  if (!URL.canParse(url) || new URL(url).protocol !== "https:") return null;
  return { mock: false, url, token, proxyKey, proxySecret };
}
