import { RedisError, type Redis, type RedisCommand } from "../limits";

// Just enough Redis for the jobs API, held in this process. It lets `next dev`
// run a whole mock separation without an Upstash database, and the tests use
// it too. It's never used on Vercel, where every function instance would get
// its own empty copy.

interface Entry {
  value: string;
  expiresAt: number | null;
}

export function memoryRedis(now: () => number = Date.now): Redis {
  const store = new Map<string, Entry>();

  function get(key: string) {
    const entry = store.get(key);
    if (entry?.expiresAt != null && entry.expiresAt <= now()) {
      store.delete(key);
      return undefined;
    }
    return entry;
  }

  function set(key: string, value: string, options: (string | number)[]) {
    const flags = options.map((option) => String(option).toUpperCase());
    if (flags.includes("NX") && get(key)) return null;
    if (flags.includes("XX") && !get(key)) return null;
    const ex = flags.indexOf("EX");
    const expiresAt = ex >= 0 ? now() + Number(options[ex + 1]) * 1000 : flags.includes("KEEPTTL") ? (get(key)?.expiresAt ?? null) : null;
    store.set(key, { value, expiresAt });
    return "OK";
  }

  function run([name, key, ...args]: RedisCommand): unknown {
    const k = String(key);
    switch (String(name).toUpperCase()) {
      case "GET":
        return get(k)?.value ?? null;
      case "MGET":
        return [k, ...args.map(String)].map((name) => get(name)?.value ?? null);
      case "GETDEL": {
        const value = get(k)?.value ?? null;
        store.delete(k);
        return value;
      }
      case "SET":
        return set(k, String(args[0]), args.slice(1));
      case "EXISTS":
        return get(k) ? 1 : 0;
      case "DEL":
        return store.delete(k) ? 1 : 0;
      case "INCR": {
        const entry = get(k);
        const value = Number(entry?.value ?? 0) + 1;
        store.set(k, { value: String(value), expiresAt: entry?.expiresAt ?? null });
        return value;
      }
      case "EXPIRE": {
        const entry = get(k);
        if (!entry) return 0;
        entry.expiresAt = now() + Number(args[0]) * 1000;
        return 1;
      }
      default:
        throw new RedisError(`memoryRedis doesn't know ${name}`);
    }
  }

  return {
    async command(command) {
      return run(command);
    },
    async transaction(commands) {
      return commands.map(run);
    },
  };
}
