import { cacheGet, cacheSet } from "../cache/cache.js";

/** Which of a person's devices is playing, so the others can show it and offer to switch.
 *  Kept in memory: it only matters for the next minute, and the API runs as one process. */

export type NowPlaying = {
  deviceId: string;
  deviceName: string;
  track: Record<string, unknown>;
  position: number;
  isPlaying: boolean;
  updatedAt: number;
};

const STALE_MS = 35_000; // devices report every 10 seconds while playing
const byUser = new Map<string, NowPlaying>();

const fresh = (s: NowPlaying | undefined) => (s && Date.now() - s.updatedAt < STALE_MS ? s : null);

export function getNowPlaying(userId: string): NowPlaying | null {
  const s = fresh(byUser.get(userId));
  if (!s) byUser.delete(userId);
  return s;
}

/** A device reports in. `start` means the person just pressed play there, which takes over from any other device.
 *  Returns whether this device is the one playing; if not, it should pause. */
export function reportNowPlaying(userId: string, report: Omit<NowPlaying, "updatedAt">, start: boolean): { active: boolean; current: NowPlaying | null } {
  const current = getNowPlaying(userId);
  const mine = !current || current.deviceId === report.deviceId;
  if (start || mine || !current.isPlaying) {
    // A paused device only keeps its place if nothing else is playing.
    if (report.isPlaying || mine) byUser.set(userId, { ...report, updatedAt: Date.now() });
    return { active: true, current: getNowPlaying(userId) };
  }
  return { active: false, current };
}

/** The last song and spot, so opening Vira on any device can pick up there. Kept for 30 days. */
export type LastPlayback = { track: Record<string, unknown>; position: number; updatedAt: number };
const lastKey = (userId: string) => `lastplay:${userId}`;

export async function saveLastPlayback(userId: string, report: Omit<NowPlaying, "updatedAt">) {
  const duration = Number(report.track.duration) || 0;
  // A finished song isn't worth picking up again.
  if (duration > 0 && report.position > duration - 5) return;
  await cacheSet(lastKey(userId), { track: report.track, position: report.position, updatedAt: Date.now() } satisfies LastPlayback, 30 * 86_400);
}

export const getLastPlayback = (userId: string) => cacheGet<LastPlayback>(lastKey(userId));
