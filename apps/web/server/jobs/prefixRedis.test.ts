import { SEPARATION_PAUSED_KEY, jobKey, separationsTodayKey } from "@stem-player-web/core";
import { expect, test, vi } from "vitest";
import { isSeparationPaused, SEPARATION_LIMIT, takeDaily } from "../limits";
import { createJobsApi } from "./api";
import { memoryRedis } from "./memoryRedis";
import { prefixKeys } from "./prefixRedis";

const JOB_ID = "3b241101-e2bb-4255-8caf-4136c566a962";

test("keeps a preview's counters and kill switch apart from production's", async () => {
  const shared = memoryRedis();
  const preview = prefixKeys(shared, "preview:");
  const now = Date.parse("2026-11-30T12:00:00Z");
  await takeDaily(preview, SEPARATION_LIMIT, "203.0.113.5", { now });
  const [mine, theirs] = await shared.transaction([["GET", `preview:${separationsTodayKey("2026-11-30")}`], ["GET", separationsTodayKey("2026-11-30")]]);
  expect(mine).toBe("1");
  expect(theirs).toBeNull();

  await shared.command(["SET", SEPARATION_PAUSED_KEY, "1"]);
  expect(await isSeparationPaused(preview)).toBe(false);
  expect(await preview.command(["MGET", jobKey(JOB_ID), SEPARATION_PAUSED_KEY])).toEqual([null, null]);
});

test("refuses a command it doesn't know the keys of", async () => {
  await expect(prefixKeys(memoryRedis(), "preview:").command(["KEYS", "*"])).rejects.toThrow(/KEYS/);
});

// What the jobs API sends to Upstash for one poll.
async function pollKeys(vercelEnv: string) {
  const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => Response.json({ result: [null, null] }));
  const env = {
    VERCEL_ENV: vercelEnv,
    UPSTASH_REDIS_REST_URL: "https://redis.test",
    UPSTASH_REDIS_REST_TOKEN: "t",
    TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
  };
  const handle = createJobsApi({ env, fetch, log: { log() {}, warn() {}, error() {} }, separator: { mock: vercelEnv !== "production", start: vi.fn() } });
  await handle({ method: "GET", path: [JOB_ID], headers: {}, body: "", ip: "203.0.113.5" });
  return fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
}

test("a preview's jobs API only touches prefixed keys", async () => {
  expect(await pollKeys("preview")).toEqual([["MGET", `preview:${jobKey(JOB_ID)}`, `preview:${SEPARATION_PAUSED_KEY}`]]);
});
