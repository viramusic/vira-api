import { cached } from "../cache/cache.js";
import { resolveVideoWithWorker } from "../providers/ytDlpWorker.js";
import type { NormalizedTrack } from "../providers/types.js";
import { searchTracks, youtubeId } from "./searchService.js";

export type VideoSeed = { id?: string; sourceUrl?: string; title: string; artist: string; duration?: number };
export type MusicVideo = { id: string; title: string };

const VIDEO = /\b(music|official)\b[^()[\]]*\bvideo\b|\bvideo\s?clip\b|\bm\/?v\b|[([](hd |4k )?video[)\]]/i;
const NOT_VIDEO = /\b(lyrics?|audio|visuali[sz]er|live|cover|karaoke|reaction|remix|sped|slowed|nightcore|instrumental|teaser|trailer|behind the scenes|making of|8d|loop|mashup|tutorial)\b/gi;

const plain = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "");

/** Uploads are often named "Artist - Song (Official Video)" on a channel like "Artist Media". */
export function songParts(title: string, artist: string): { song: string; artist: string } {
  const bare = title.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").replace(/\s(ft|feat|featuring)\b.*$/i, "").trim();
  const channel = artist.replace(/\b(official|media|vevo|music|topic|tv|channel)\b|vevo$/gi, "").trim() || artist;
  const [first, ...rest] = bare.split(/\s[-–—]\s/);
  if (!rest.length) return { song: bare, artist: channel };
  const last = rest[rest.length - 1];
  if (plain(last) === plain(channel)) return { song: first, artist: channel };
  return { song: rest.join(" "), artist: first };
}

/** 0 means it isn't this song's music video. */
export function videoScore(seed: VideoSeed, t: Pick<NormalizedTrack, "title" | "duration"> & { author: string }): number {
  const want = songParts(seed.title, seed.artist);
  const title = plain(t.title);
  if (!plain(want.song) || !title.includes(plain(want.song))) return 0;
  if (!(title + plain(t.author)).includes(plain(want.artist))) return 0;
  // Live versions and remixes only count if that's the song being played.
  const unwanted = (t.title.match(NOT_VIDEO) ?? []).filter((w) => !seed.title.toLowerCase().includes(w.toLowerCase()));
  if (unwanted.length) return 0;
  if (seed.duration && t.duration && (t.duration < seed.duration * 0.6 || t.duration > seed.duration + 240)) return 0;
  const ownChannel = plain(t.author).includes(plain(want.artist));
  if (VIDEO.test(t.title)) return ownChannel ? 3 : 2;
  // Older official videos are just called "Artist - Song", on the artist's own channel.
  const parts = t.title.split(/\s[-–—]\s/);
  return ownChannel && parts.length === 2 && plain(parts[0]) === plain(want.artist) && plain(parts[1]) === plain(want.song) ? 1 : 0;
}

export async function findMusicVideo(seed: VideoSeed): Promise<MusicVideo | null> {
  const own = youtubeId(seed.id, seed.sourceUrl);
  if (own && videoScore(seed, { title: seed.title, author: seed.artist, duration: seed.duration ?? 0 }) > 0) return { id: own, title: seed.title };
  const { song, artist } = songParts(seed.title, seed.artist);
  const results = await searchTracks(`${artist} ${song} official music video`, 15, 0, ["lavalink"]);
  let best: { score: number; video: MusicVideo } | null = null;
  for (const t of results) {
    const id = youtubeId(t.id, t.sourceUrl);
    const score = videoScore(seed, { title: t.title, author: t.artist.name, duration: t.duration });
    if (id && score > (best?.score ?? 0)) best = { score, video: { id, title: t.title } };
  }
  return best?.video ?? null;
}

/** Links to the picture and the sound. Like song links, they only work from this server's address. */
export async function getVideoStreams(videoId: string, fresh = false) {
  const lifetime = (s: { videoUrl: string } | null) => {
    const expires = Number(s?.videoUrl.match(/[?&]expire=(\d{10})/)?.[1]);
    return expires ? Math.min(expires - Date.now() / 1000 - 1800, 5 * 3600) : 0;
  };
  return cached(`video:${videoId}`, { ttl: lifetime, local: true, refresh: fresh }, () =>
    resolveVideoWithWorker(`https://www.youtube.com/watch?v=${videoId}`),
  );
}
