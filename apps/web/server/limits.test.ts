import { SEPARATION_PAUSED_KEY, separationsPerIpKey, separationsTodayKey } from "@stem-player-web/core";
import { describe, expect, test, vi } from "vitest";
import {
  FEEDBACK_LIMIT,
  MIN_SEPARATOR_TOKEN_LENGTH,
  SEPARATION_LIMIT,
  isSeparationPaused,
  separatorFromEnv,
  takeDaily,
  upstash,
  type Redis,
  type RedisCommand,
} from "./limits";

const NOON = Date.parse("2026-11-12T12:00:00Z");
const NEXT_DAY = Date.parse("2026-11-13T00:00:01Z");

// Just enough of Redis for the limiters and the kill switch.
function memoryRedis() {
  const store = new Map<string, string>();
  const run = ([name, key]: RedisCommand) => {
    const k = String(key);
    if (name === "INCR") {
      const next = Number(store.get(k) ?? 0) + 1;
      store.set(k, String(next));
      return next;
    }
    if (name === "EXPIRE") return store.has(k) ? 1 : 0;
    if (name === "EXISTS") return store.has(k) ? 1 : 0;
    throw new Error(`memoryRedis can't run ${name}`);
  };
  const redis: Redis = {
    async command(command) {
      return run(command);
    },
    async transaction(commands) {
      return commands.map(run);
    },
  };
  return { redis, store };
}

function downRedis(): Redis {
  return {
    command: async () => Promise.reject(new Error("ECONNRESET")),
    transaction: async () => Promise.reject(new Error("ECONNRESET")),
  };
}

describe("separation limit", () => {
  test("lets an IP make three a day", async () => {
    const { redis } = memoryRedis();
    for (let i = 0; i < 3; i++) expect(await takeDaily(redis, SEPARATION_LIMIT, "1.1.1.1", { now: NOON })).toEqual({ ok: true });
    expect(await takeDaily(redis, SEPARATION_LIMIT, "1.1.1.1", { now: NOON })).toEqual({ ok: false, retryAfter: 12 * 60 * 60 });
    expect(await takeDaily(redis, SEPARATION_LIMIT, "2.2.2.2", { now: NOON })).toEqual({ ok: true });
  });

  test("stops everybody after fifty a day", async () => {
    const { redis } = memoryRedis();
    for (let i = 0; i < 50; i++) expect((await takeDaily(redis, SEPARATION_LIMIT, `10.0.0.${i}`, { now: NOON })).ok).toBe(true);
    expect((await takeDaily(redis, SEPARATION_LIMIT, "10.0.1.1", { now: NOON })).ok).toBe(false);
  });

  test("an IP over its own cap doesn't use up the shared one", async () => {
    const { redis, store } = memoryRedis();
    for (let i = 0; i < 20; i++) await takeDaily(redis, SEPARATION_LIMIT, "1.1.1.1", { now: NOON });
    expect(store.get(separationsTodayKey("2026-11-12"))).toBe("3");
  });

  test("starts again at midnight UTC", async () => {
    const { redis } = memoryRedis();
    for (let i = 0; i < 4; i++) await takeDaily(redis, SEPARATION_LIMIT, "1.1.1.1", { now: NOON });
    expect(await takeDaily(redis, SEPARATION_LIMIT, "1.1.1.1", { now: NEXT_DAY })).toEqual({ ok: true });
  });

  test("counts apart from feedback", async () => {
    const { redis, store } = memoryRedis();
    for (let i = 0; i < 5; i++) await takeDaily(redis, FEEDBACK_LIMIT, "1.1.1.1", { now: NOON });
    expect(await takeDaily(redis, SEPARATION_LIMIT, "1.1.1.1", { now: NOON })).toEqual({ ok: true });
    expect(store.get(separationsPerIpKey("2026-11-12", "1.1.1.1"))).toBe("1");
  });

  test("throws when Redis is down, so the caller can refuse", async () => {
    await expect(takeDaily(downRedis(), SEPARATION_LIMIT, "1.1.1.1")).rejects.toThrow("ECONNRESET");
  });
});

describe("kill switch", () => {
  test("is off while the key is missing", async () => {
    const { redis } = memoryRedis();
    expect(await isSeparationPaused(redis)).toBe(false);
  });

  test.each(["1", "0", "", "false"])("any value pauses separation, even %j", async (value) => {
    const { redis, store } = memoryRedis();
    store.set(SEPARATION_PAUSED_KEY, value);
    expect(await isSeparationPaused(redis)).toBe(true);
  });

  test("deleting the key resumes separation", async () => {
    const { redis, store } = memoryRedis();
    store.set(SEPARATION_PAUSED_KEY, "1");
    expect(await isSeparationPaused(redis)).toBe(true);
    store.delete(SEPARATION_PAUSED_KEY);
    expect(await isSeparationPaused(redis)).toBe(false);
  });

  test("counts as paused when Redis can't answer", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await isSeparationPaused(downRedis())).toBe(true);
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  test("counts as paused on a reply it doesn't understand", async () => {
    const redis: Redis = { command: async () => null, transaction: async () => [] };
    expect(await isSeparationPaused(redis)).toBe(true);
  });

  test("asks Upstash with one EXISTS, outside a transaction", async () => {
    const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ result: 0 }));
    const signal = new AbortController().signal;
    expect(await isSeparationPaused(upstash({ url: "https://redis.test/", token: "t", fetch }), signal)).toBe(false);
    expect(fetch).toHaveBeenCalledOnce();
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe("https://redis.test");
    expect(JSON.parse(String(init?.body))).toEqual(["EXISTS", SEPARATION_PAUSED_KEY]);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer t");
    expect(init?.signal).toBe(signal);
  });

  test.each([
    ["unreachable", async () => Promise.reject(new TypeError("fetch failed"))],
    ["refusing the token", async () => new Response("Unauthorized", { status: 401 })],
    ["out of free commands", async () => Response.json({ error: "ERR max requests limit exceeded" }, { status: 400 })],
    ["answering with an error", async () => Response.json({ error: "WRONGTYPE" })],
    ["answering with nonsense", async () => new Response("<html>")],
  ])("counts as paused when Upstash is %s", async (_case, fetch) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await isSeparationPaused(upstash({ url: "https://redis.test", token: "t", fetch }))).toBe(true);
    error.mockRestore();
  });
});

describe("upstash errors", () => {
  test("a used-up quota names itself in the log", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const fetch = async () => Response.json({ error: "ERR max requests limit exceeded" }, { status: 400 });
    expect(await isSeparationPaused(upstash({ url: "https://redis.test", token: "t", fetch }))).toBe(true);
    expect(String(error.mock.calls[0]?.[1])).toBe("Upstash answered 400: ERR max requests limit exceeded");
    error.mockRestore();
  });

  test("a large non-JSON failure is cut short", async () => {
    const fetch = async () => new Response(`<html>${"x".repeat(100_000)}</html>`, { status: 502 });
    const failure = upstash({ url: "https://redis.test", token: "t", fetch }).command(["EXISTS", "k"]);
    await expect(failure).rejects.toThrow(/^Upstash answered 502: <html>x+$/);
    await expect(failure).rejects.toSatisfy((err: Error) => err.message.length < 300);
  });

  test("an empty failure still gives the status", async () => {
    const fetch = async () => new Response(null, { status: 401 });
    await expect(upstash({ url: "https://redis.test", token: "t", fetch }).transaction([["GET", "k"]])).rejects.toThrow(/^Upstash answered 401$/);
  });
});

describe("separator target", () => {
  const token = "a".repeat(64);
  const real = {
    VERCEL_ENV: "production",
    SEPARATOR_URL: "https://worker.modal.run",
    SEPARATOR_TOKEN: token,
    SEPARATOR_PROXY_KEY: "wk-proxy",
    SEPARATOR_PROXY_SECRET: "ws-proxy",
  };

  test("production gets the real worker", () => {
    expect(separatorFromEnv(real)).toEqual({ mock: false, url: "https://worker.modal.run", token, proxyKey: "wk-proxy", proxySecret: "ws-proxy" });
  });

  test.each([["preview"], ["development"], [undefined]])("VERCEL_ENV %s gets the mock, even with the real settings", (env) => {
    expect(separatorFromEnv({ ...real, VERCEL_ENV: env })).toEqual({ mock: true });
  });

  test.each([
    ["no URL", { SEPARATOR_URL: undefined }],
    ["no token", { SEPARATOR_TOKEN: "" }],
    ["a short token", { SEPARATOR_TOKEN: "a".repeat(MIN_SEPARATOR_TOKEN_LENGTH - 1) }],
    ["no proxy key", { SEPARATOR_PROXY_KEY: undefined }],
    ["a blank proxy secret", { SEPARATOR_PROXY_SECRET: " " }],
    ["a plain http URL", { SEPARATOR_URL: "http://worker.modal.run" }],
    ["a URL that doesn't parse", { SEPARATOR_URL: "worker.modal.run" }],
  ])("production with %s gets nothing rather than the mock", (_case, override) => {
    expect(separatorFromEnv({ ...real, ...override })).toBeNull();
  });
});
