// TEMPORARY SHIM: these names are coming to server/limits.ts. Delete this file
// and import them from there once they exist.
import { SEPARATION_PAUSED_KEY, separationsPerIpKey, separationsTodayKey } from "@stem-player-web/core";
import type { DailyLimit, Redis } from "./limits";

export const SEPARATION_LIMIT: DailyLimit = {
  perIp: 3,
  overall: 50,
  ipKey: separationsPerIpKey,
  dayKey: separationsTodayKey,
};

export async function isSeparationPaused(redis: Redis, signal?: AbortSignal): Promise<boolean> {
  try {
    const [exists] = await redis.transaction([["EXISTS", SEPARATION_PAUSED_KEY]], signal);
    return exists !== 0;
  } catch (err) {
    console.error("[limits] kill switch unreadable, treating as paused:", err instanceof Error ? err.message : err);
    return true;
  }
}
