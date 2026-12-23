import { monochromeProvider, searchAllVersions } from "../providers/monochrome.js";
import { resolveYouTubeAudio } from "../providers/youtubeStream.js";
import { logger } from "../config/logger.js";
import type { NormalizedTrack } from "../providers/types.js";

type Fix = {
  /** Every release this is about, whichever one was asked for. */
  isrcs: string[];
  /** The release that really has the explicit recording, when the labels are swapped. */
  play?: string;
  /** The official video, when no release has the explicit recording. `length` is in milliseconds. */
  video?: { id: string; title: string; author: string; length: number };
};

/**
 * Songs where Monochrome's "explicit" release is really the clean recording. Labels can't show this, so
 * each one was found by comparing the sound itself with other copies. Check at least two before adding
 * one: Deezer's preview clips are sometimes swapped too.
 */
const FIXES: Fix[] = [
  // Drake - God's Plan: the two files are swapped.
  { isrcs: ["USCM51800004", "USCM51800005"], play: "USCM51800005" },
  // Meek Mill - Nightmares To Dreams: both files are the clean recording.
  {
    isrcs: ["QM24S2604416", "QM24S2604415"],
    video: { id: "CwKb85C0ZuA", title: "Meek Mill - Nightmares To Dreams (Official Video)", author: "Meek Mill", length: 189_000 },
  },
];

export type FixedPlayback = { source: string; url?: string; lavalink?: { loadType: string; info: any } };

/** The real explicit recording of a song on the list. Null when it isn't on it, or that recording can't be played. */
export async function explicitRecording(track: NormalizedTrack, quality: "auto" | "high" | "lossless", playsVideos: boolean): Promise<FixedPlayback | null> {
  const fix = track.isrc ? FIXES.find((f) => f.isrcs.includes(track.isrc!)) : undefined;
  if (!fix) return null;
  if (fix.play) {
    const all = await searchAllVersions(`${track.artist.name} ${track.title}`).catch(() => [] as NormalizedTrack[]);
    for (const t of all.filter((t) => t.isrc === fix.play)) {
      const stream = await monochromeProvider.resolveByTrackId(t.id.replace(/^monochrome:/, ""), quality).catch(() => null);
      if (stream?.url) {
        logger.info({ stage: "resolve.version_fix", isrc: fix.play }, "Playing the release that really is explicit");
        return { source: "monochrome", url: stream.url };
      }
    }
  }
  if (fix.video) {
    const { id, ...about } = fix.video;
    const uri = `https://www.youtube.com/watch?v=${id}`;
    const lavalink = { loadType: "track", info: { ...about, uri } };
    const url = await resolveYouTubeAudio(uri, quality).catch(() => null);
    if (url || playsVideos) {
      logger.info({ stage: "resolve.version_fix", isrc: track.isrc, video: id, onServer: Boolean(url) }, "Playing the official video's sound, as no release is explicit");
      // Without a link, the desktop app plays the video itself.
      return url ? { source: "youtube", url, lavalink } : { source: "lavalink", lavalink };
    }
  }
  return null;
}
