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

const STALE_MS = 75_000; // devices report every 30 seconds while playing (10 in apps before 0.4.13)
const byUser = new Map<string, NowPlaying>();

/** Devices listening live for changes, so one that's been taken over can pause straight away. */
const listeners = new Map<string, Set<(np: NowPlaying | null) => void>>();

export function watchNowPlaying(userId: string, fn: (np: NowPlaying | null) => void): () => void {
  let set = listeners.get(userId);
  if (!set) listeners.set(userId, (set = new Set()));
  set.add(fn);
  return () => {
    set!.delete(fn);
    if (set!.size === 0) listeners.delete(userId);
  };
}

function announce(userId: string, before: NowPlaying | null) {
  const now = getNowPlaying(userId);
  // A change of device, song or playing/paused is news, and so is skipping within the song. Regular check-ins aren't.
  const expected = before ? before.position + (before.isPlaying ? (Date.now() - before.updatedAt) / 1000 : 0) : 0;
  const skipped = Boolean(before && now && Math.abs(now.position - expected) > 5);
  if (before?.deviceId === now?.deviceId && before?.isPlaying === now?.isPlaying && before?.track.id === now?.track.id && !skipped) return;
  for (const fn of listeners.get(userId) ?? []) {
    try { fn(now); } catch { /* a closed stream */ }
  }
}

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
    announce(userId, current);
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
