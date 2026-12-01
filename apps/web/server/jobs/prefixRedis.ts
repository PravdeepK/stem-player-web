import { RedisError, type Redis, type RedisCommand } from "../limits";

// Previews share production's one free Upstash database. Their Turnstile test
// keys always pass, so without this anyone with a preview URL could use up
// production's 50 separations a day, or read and write its job records.
// Behind a prefix, a preview has its own counters, jobs and kill switch.

// Where each command keeps its keys. An unlisted command is refused rather
// than sent unprefixed.
const ALL_ARGS = "all";
const KEY_ARGS: Record<string, typeof ALL_ARGS | number> = {
  GET: 1,
  SET: 1,
  GETDEL: 1,
  EXISTS: ALL_ARGS,
  DEL: ALL_ARGS,
  MGET: ALL_ARGS,
  INCR: 1,
  EXPIRE: 1,
};

export function prefixKeys(redis: Redis, prefix: string): Redis {
  function rewrite(command: RedisCommand): RedisCommand {
    const [name, ...args] = command;
    const keys = KEY_ARGS[String(name).toUpperCase()];
    if (keys === undefined) throw new RedisError(`prefixKeys doesn't know where ${name} keeps its keys`);
    return [name, ...args.map((arg, i) => (keys === ALL_ARGS || i + 1 === keys ? `${prefix}${arg}` : arg))];
  }
  return {
    command: async (command, signal) => redis.command(rewrite(command), signal),
    transaction: async (commands, signal) => redis.transaction(commands.map(rewrite), signal),
  };
}
