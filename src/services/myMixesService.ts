import { z } from "zod";
import { prisma } from "../db/prisma.js";
import { cleanArtistName } from "./artistName.js";

/** My Mixes, kept on the account so every device shows the same ones. They're made fresh each day (UTC). */
export const MAX_MIXES = 6;

const text = z.string().max(400);
const link = z.string().max(1500).regex(/^https?:\/\//);
export const trackSchema = z.object({
  id: text.min(1),
  title: text.min(1),
  artist: text,
  album: text.catch(""),
  duration: z.number().min(0).max(86_400).catch(0),
  cover: link.catch(""),
  provider: z.string().max(40).optional().catch(undefined),
  sourceUrl: link.optional().catch(undefined),
  isrc: z.string().max(20).nullish().catch(undefined),
});
export const mixesSchema = z.object({
  mixes: z.array(z.object({ artist: z.string().trim().min(1).max(200), cover: link.catch(""), tracks: z.array(trackSchema).min(5).max(50) })).max(MAX_MIXES),
});
type MixInput = z.infer<typeof mixesSchema>["mixes"][number];
type MixTrack = MixInput["tracks"][number];

export const today = (now = new Date()) => now.toISOString().slice(0, 10);

type HistoryRow = { title: string; artistName: string; albumTitle: string | null; artwork: string | null; duration: number; provider: string | null; providerId: string | null; metadata?: unknown };

/** The artists played most on any device, each with the songs of theirs played most. Rows are newest first. */
export function seedsFromHistory(rows: HistoryRow[]) {
  const artists = new Map<string, { artist: string; cover: string; plays: number; songs: Map<string, { track: MixTrack; count: number }> }>();
  for (const h of rows) {
    const id = h.providerId || "";
    const artistName = cleanArtistName(h.artistName, h.title);
    const name = artistName.split(/,| & | feat\.? | ft\.? | x /i)[0]!.trim();
    if (!id || !name || h.provider === "local" || /^local[_-]/.test(id) || /^(unknown artist|local file)$/i.test(name)) continue;
    const key = name.toLowerCase();
    let a = artists.get(key);
    if (!a) artists.set(key, (a = { artist: name, cover: "", plays: 0, songs: new Map() }));
    const cover = /^https?:\/\//.test(h.artwork || "") ? h.artwork! : "";
    a.cover ||= cover;
    a.plays++;
    const songKey = h.title.toLowerCase();
    const song = a.songs.get(songKey);
    if (song) song.count++;
    else {
      const sourceUrl = (h.metadata as { sourceUrl?: unknown } | null)?.sourceUrl;
      a.songs.set(songKey, {
        count: 1,
        track: { id, title: h.title, artist: artistName, album: h.albumTitle || "", duration: h.duration, cover, ...(h.provider ? { provider: h.provider } : {}), ...(typeof sourceUrl === "string" ? { sourceUrl } : {}) },
      });
    }
  }
  return [...artists.values()]
    .filter((a) => a.plays >= 2)
    .sort((a, b) => b.plays - a.plays)
    .slice(0, MAX_MIXES)
    .map(({ songs, ...a }) => ({ ...a, tracks: [...songs.values()].sort((x, y) => y.count - x.count).slice(0, 8).map((s) => s.track) }));
}

/** Mixes to add: artists that don't have one today, up to the limit. The first device to save one wins. */
export function newMixes(existing: string[], incoming: MixInput[]): MixInput[] {
  const taken = new Set(existing.map((a) => a.toLowerCase()));
  const out: MixInput[] = [];
  for (const m of incoming) {
    if (taken.size >= MAX_MIXES) break;
    if (taken.has(m.artist.toLowerCase())) continue;
    taken.add(m.artist.toLowerCase());
    out.push(m);
  }
  return out;
}

export async function getMixes(userId: string) {
  const rows = await prisma.dailyMix.findMany({ where: { userId, validForDate: today() }, orderBy: { slot: "asc" } });
  return rows.map((r: { title: string; artwork: string | null; metadata: unknown; generatedAt: Date }) => ({
    id: `mix:${r.title.toLowerCase()}`,
    name: `${r.title} Mix`,
    artist: r.title,
    cover: r.artwork || "",
    tracks: ((r.metadata as { tracks?: MixTrack[] } | null)?.tracks ?? []),
    builtAt: r.generatedAt.getTime(),
  }));
}

export async function getMixSeeds(userId: string) {
  const rows = await prisma.listeningHistory.findMany({
    where: { userId },
    orderBy: { playedAt: "desc" },
    take: 2000,
    select: { title: true, artistName: true, albumTitle: true, artwork: true, duration: true, provider: true, providerId: true, metadata: true },
  });
  return seedsFromHistory(rows);
}

// One save at a time per person, so two devices opening together can't both add the same artist.
const saving = new Map<string, Promise<unknown>>();

export async function saveMixes(userId: string, incoming: MixInput[]) {
  const job = (saving.get(userId) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const day = today();
    const existing = await prisma.dailyMix.findMany({ where: { userId, validForDate: day }, select: { title: true, slot: true } });
    const start = Math.max(-1, ...existing.map((m: { slot: number }) => m.slot)) + 1;
    const add = newMixes(existing.map((m: { title: string }) => m.title), incoming);
    if (add.length) {
      await prisma.dailyMix.createMany({
        data: add.map((m, i) => ({ userId, slot: start + i, title: m.artist, artwork: m.cover || null, seedType: "artists", seedValue: m.artist, validForDate: day, metadata: { tracks: m.tracks } })),
        skipDuplicates: true,
      });
    }
    // Earlier days' mixes aren't shown again; ones worth keeping were saved as playlists.
    await prisma.dailyMix.deleteMany({ where: { userId, validForDate: { lt: day } } });
    return getMixes(userId);
  });
  saving.set(userId, job);
  try {
    return await job;
  } finally {
    if (saving.get(userId) === job) saving.delete(userId);
  }
}
