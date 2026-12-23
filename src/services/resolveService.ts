import { getProvider } from "../providers/index.js";
import { searchTracks } from "./searchService.js";
import { lavalink } from "../lavalink/client.js";
import { nodelink, nodelinkReady } from "../lavalink/nodelink.js";
import { logger } from "../config/logger.js";
import { cached } from "../cache/cache.js";
import { extractVideoId } from "../providers/youtubeStream.js";
import { monochromeProvider, resolveAlternateVersion } from "../providers/monochrome.js";
import { cleanedQueries, pickVersion, titleAsked } from "./songMatch.js";
import { explicitRecording } from "./versionFixes.js";
import type { NormalizedTrack, PlaybackType } from "../providers/types.js";

export interface PlaybackResolution {
  track: NormalizedTrack | { title: string; artist?: string | null; artwork?: string | null; duration?: number };
  playable: boolean;
  playbackType: PlaybackType | "lavalink";
  source: string;
  url?: string | null;
  lavalink?: { loadType: string; track?: string; info?: any } | null;
  reason?: string;
}

function parseProviderId(id: string): { provider: string; rawId: string } | null {
  const idx = id.indexOf(":");
  if (idx <= 0) return null;
  return { provider: id.slice(0, idx), rawId: id.slice(idx + 1) };
}

export async function getTrackById(id: string): Promise<NormalizedTrack | null> {
  const parsed = parseProviderId(id);
  if (!parsed) return null;
  const provider = getProvider(parsed.provider);
  if (!provider?.getTrack) return null;
  return await provider.getTrack(id);
}

type AudioQuality = "auto" | "high" | "lossless";
type ResolveInput = { trackId?: string; query?: string; sourceUrl?: string; provider?: string; quality?: AudioQuality; /** Keep clean releases instead of swapping in the explicit one. */ cleanOnly?: boolean; /** The app can play a video itself when this server gets no link for it. */ playsVideos?: boolean };

/** Stream links say when they stop working. Keep them until ten minutes before that. */
function linkLifetime(result: PlaybackResolution): number {
  if (!result.url) return 0;
  const expires = Number(result.url.match(/[?&]expire=(\d{10})/)?.[1]);
  return expires ? Math.min(expires - Date.now() / 1000 - 600, 6 * 3600) : 600;
}

/** `fresh` skips the cached link, for when it turned out not to play. */
export async function resolvePlayback(input: ResolveInput, fresh = false): Promise<PlaybackResolution> {
  const isYouTube = Boolean(input.sourceUrl && /youtube\.com|youtu\.be/i.test(input.sourceUrl));
  const videoId = isYouTube ? extractVideoId(input.sourceUrl!) : null;
  const key = videoId ? `yt:${videoId}` : JSON.stringify([input.sourceUrl, input.trackId, input.query, input.provider, input.cleanOnly ? "clean" : "", input.playsVideos ? "" : "links"]);
  // Links only work from the server that asked for them, so they stay out of the shared cache.
  return cached(`resolve:${key}`, { ttl: linkLifetime, local: true, refresh: fresh }, () => resolveUncached(input));
}

async function resolveUncached(input: ResolveInput): Promise<PlaybackResolution> {
  const quality = input.quality || "auto";
  let track: NormalizedTrack | null = null;
  const started = Date.now();
  logger.info({ stage: "resolve.start", hasTrackId: Boolean(input.trackId), hasQuery: Boolean(input.query), hasSourceUrl: Boolean(input.sourceUrl), provider: input.provider || null }, "Playback resolve requested");

  // If caller provided an exact Lavalink/YouTube source URL, resolve it directly.
  if (input.sourceUrl && /youtube\.com|youtu\.be/i.test(input.sourceUrl)) {
    try {
      const { resolveYouTubeAudio } = await import("../providers/youtubeStream.js");
      const audioUrl = await resolveYouTubeAudio(input.sourceUrl, quality);
      if (audioUrl) {
        logger.info({ stage: "resolve.youtube_source.ok", ms: Date.now() - started }, "Resolved direct YouTube source URL");
        return {
          track: { title: input.query || "YouTube Track", artist: null, artwork: null },
          playable: true,
          playbackType: "full",
          source: "youtube",
          url: audioUrl,
        };
      }
    } catch (err) {
      logger.warn({ stage: "resolve.youtube_source.error", message: err instanceof Error ? err.message : String(err) }, "Direct YouTube source resolution failed");
    }
  }

  // Spotify URL/track: use Lavalink (spotify source manager) to resolve metadata, then get playable audio.
  if (input.sourceUrl && /open\.spotify\.com\/track\//i.test(input.sourceUrl)) {
    try {
      logger.info({ stage: "resolve.spotify.load", sourceUrlHost: "open.spotify.com" }, "Resolving Spotify track via Lavalink");
      const loaded = await lavalink.loadTracks(input.sourceUrl);
      const t = loaded?.loadType === "track" ? loaded.data : (loaded?.loadType === "search" ? loaded.data?.[0] : loaded?.data?.tracks?.[0]);
      const info = t?.info;
      if (info) {
        const q = `${info.author || ""} ${info.title || input.query || ""}`.trim();
        // Prefer resolving the matched YouTube/source URL if present.
        if (info.uri && /youtube\.com|youtu\.be/i.test(info.uri)) {
          const { resolveYouTubeAudio } = await import("../providers/youtubeStream.js");
          const audioUrl = await resolveYouTubeAudio(info.uri, quality);
          if (audioUrl) {
            logger.info({ stage: "resolve.spotify.youtube_ok", ms: Date.now() - started }, "Resolved Spotify track via YouTube audio");
            return { track: { title: info.title || input.query || "Track", artist: info.author || null, artwork: info.artworkUrl || null, duration: info.length ? Math.round(info.length/1000) : undefined }, playable: true, playbackType: "full", source: "spotify->youtube", url: audioUrl, lavalink: { loadType: loaded.loadType, info } };
          }
        }
        const lavalinkResult = await tryLavalinkResolve(q || input.query || info.title || "", undefined, quality);
        if (lavalinkResult?.url) return { ...lavalinkResult, source: "spotify" };
        if (lavalinkResult) return lavalinkResult;
      }
      logger.warn({ stage: "resolve.spotify.no_match", loadType: loaded?.loadType || null }, "Spotify Lavalink lookup did not yield a playable match");
    } catch (err) {
      logger.warn({ stage: "resolve.spotify.error", message: err instanceof Error ? err.message : String(err) }, "Spotify resolve failed");
    }
    // fall through to normal query resolution
  }

  // Prefer Monochrome first when requested (audio source priority).
  const wantsMonochrome = input.provider === "monochrome" || String(input.trackId || "").startsWith("monochrome:");
  if (wantsMonochrome) {
    const rawId = String(input.trackId || "").replace(/^monochrome:/, "").trim();
    if (rawId) {
      // Look up the song so a clean copy can be swapped for the explicit release, and a copy with no stream for one that has.
      const info = await monochromeProvider.getTrack!(rawId).catch(() => null);
      const fixed = info && !input.cleanOnly ? await explicitRecording(info, quality, Boolean(input.playsVideos)) : null;
      if (fixed) return { track: info!, playable: true, playbackType: "full", ...fixed };
      let mc: any = null;
      if (info && !info.explicit && !input.cleanOnly) {
        const alt = await resolveAlternateVersion(`${info.artist.name} ${info.title}`, { title: info.title, artist: info.artist.name, skipId: info.id, preferExplicit: true }, quality).catch(() => null);
        if (alt?.stream?.url && alt.id !== info.id) {
          const altInfo = await monochromeProvider.getTrack!(alt.id).catch(() => null);
          if (altInfo?.explicit) {
            logger.info({ stage: "resolve.monochrome.explicit_swap" }, "Playing the explicit release instead of the clean one");
            mc = alt.stream;
          }
        }
      }
      if (!mc) mc = await monochromeProvider.resolveByTrackId(rawId, quality).catch(() => {
        logger.warn({ stage: "resolve.monochrome.error" }, "Monochrome failed, trying YouTube");
        return null;
      });
      if (!mc?.url && info) {
        const alt = await resolveAlternateVersion(`${info.artist.name} ${info.title}`, { title: info.title, artist: info.artist.name, skipId: info.id, preferExplicit: !input.cleanOnly }, quality).catch(() => null);
        if (alt?.stream?.url) {
          logger.info({ stage: "resolve.monochrome.alternate" }, "Track had no stream; playing another release of the same song");
          mc = alt.stream;
        }
      }
      if (mc?.url) {
        logger.info({ stage: "resolve.monochrome.ok", quality: mc.quality, lossless: mc.lossless, format: mc.format }, "Resolved via Monochrome");
        return {
          track: { title: input.query || "Track", artist: null, artwork: null },
          playable: true,
          playbackType: "full",
          source: "monochrome",
          url: mc.url,
        };
      }
    }
    // Monochrome unavailable/missing: fall back to YouTube audio.
    if (input.query) {
      const lavalinkResult = await tryLavalinkResolve(input.query, undefined, quality);
      if (lavalinkResult) return lavalinkResult;
    }
  }

  if (input.trackId) {
    track = await getTrackById(input.trackId);
  } else if (input.query) {
    // Keep general search parallel, but only start YouTube playback search on fallback.
    const provider = input.provider && ["jamendo", "musicbrainz", "lavalink", "spotify"].includes(input.provider)
      ? [input.provider]
      : ["monochrome"];
    const results = await searchTracks(input.query, 5, 0, provider);
    track = pickVersion(input.query, results, input.cleanOnly);
    if (!track && provider[0] === "monochrome") {
      // Names from videos find nothing, or the wrong song, until the extras are gone.
      for (const q of cleanedQueries(input.query)) {
        track = pickVersion(q, await searchTracks(q, 12, 0, provider), input.cleanOnly);
        if (track) {
          logger.info({ stage: "resolve.monochrome.cleaned_name" }, "Found the song after tidying its name");
          break;
        }
      }
    }
    // Monochrome always finds something. A song with another name is the wrong song, so look elsewhere instead.
    track ??= (provider[0] === "monochrome" ? results.find((t) => titleAsked(input.query!, t)) : results[0]) ?? null;
    if (track?.provider === "monochrome" && track.explicit === false && !input.cleanOnly) {
      // Only a clean copy so far: look further down the results for the explicit one.
      const q = `${track.artist.name} ${track.title}`;
      const better = pickVersion(q, await searchTracks(q, 25, 0, provider));
      if (better?.explicit) {
        logger.info({ stage: "resolve.monochrome.explicit_swap" }, "Playing the explicit release instead of the clean one");
        track = better;
      }
    }
  }

  if (!track && input.query) {
    // Try Lavalink direct search as a last resort
    const lavalinkResult = await tryLavalinkResolve(input.query, undefined, quality);
    if (lavalinkResult) return lavalinkResult;
    logger.info({ stage: "resolve.not_found", ms: Date.now() - started }, "No matching track found");
    return { track: { title: input.query }, playable: false, playbackType: "none", source: "unknown", reason: "No matching track found" };
  }

  if (!track) {
    return { track: { title: input.query || input.trackId || "Unknown" }, playable: false, playbackType: "none", source: "unknown", reason: "Track not found" };
  }

  if (track.provider === "monochrome" && !input.cleanOnly) {
    const fixed = await explicitRecording(track, quality, Boolean(input.playsVideos));
    if (fixed) return { track, playable: true, playbackType: "full", ...fixed };
  }

  // Monochrome playback (direct stream URL, supports quality/lossless when available)
  if ((track.provider === "monochrome" || input.provider === "monochrome") && track.id) {
    const raw = String(track.id).replace(/^monochrome:/, "");
    if (raw) {
      const mc = await monochromeProvider.resolveByTrackId(raw, quality).catch(() => {
        logger.warn({ stage: "resolve.monochrome.error" }, "Monochrome failed, trying Lavalink");
        return null;
      });
      if (mc?.url) {
        logger.info({ stage: "resolve.monochrome.ok", quality: mc.quality, lossless: mc.lossless, format: mc.format }, "Resolved via Monochrome");
        return { track, playable: true, playbackType: "full", source: "monochrome", url: mc.url, reason: undefined };
      }
    }
  }

  // 1) Provider-direct playback (Jamendo authorized stream URL)
  const provider = getProvider(track.provider);
  if (track.provider !== "monochrome" && provider?.resolvePlayback) {
    const resolved = await provider.resolvePlayback(track);
    if (resolved?.url) {
      logger.info({ stage: "resolve.provider_direct.ok", provider: track.provider, ms: Date.now() - started }, "Resolved via provider direct URL");
      return {
        track,
        playable: true,
        playbackType: resolved.type,
        source: track.provider,
        url: resolved.url,
      };
    }
  }

  // 2) Lavalink fallback (search by "artist title")
  const query = `${track.artist.name} ${track.title}`.trim();
  const lavalinkResult = await tryLavalinkResolve(query, track, quality);
  if (lavalinkResult && lavalinkResult.url) return lavalinkResult;

  // 3) If search result was Lavalink-only (no browser-playable URL), try to resolve the actual source.
  if (track.provider === "lavalink") {
    // Prefer exact YouTube stream for the selected Lavalink/YouTube result.
    if (track.sourceUrl && /youtube\.com|youtu\.be/i.test(track.sourceUrl)) {
      try {
        const { resolveYouTubeAudio } = await import("../providers/youtubeStream.js");
        const audioUrl = await resolveYouTubeAudio(track.sourceUrl, quality);
        if (audioUrl) {
          logger.info({ stage: "resolve.lavalink_source.youtube_ok", ms: Date.now() - started }, "Resolved Lavalink sourceUrl to YouTube audio");
          return { track, playable: true, playbackType: "full", source: "youtube", url: audioUrl };
        }
      } catch (err) {
        logger.warn({ stage: "resolve.lavalink_source.youtube_error", message: err instanceof Error ? err.message : String(err) }, "Lavalink sourceUrl YouTube resolution failed");
      }
    }

    // Fallbacks (may not be the exact same recording).
    try {
      const { searchOnlineTracks } = await import("../providers/audiusFallback.js");
      const matches = await searchOnlineTracks(query, 5);
      const m = matches.find((x) => x.playbackUrl);
      if (m?.playbackUrl) {
        return { track: m, playable: true, playbackType: m.playbackType, source: "audius", url: m.playbackUrl };
      }
    } catch {}
    try {
      const jamendoMatches = await searchTracks(query, 5, 0, ["jamendo"]);
      const j = jamendoMatches.find((m) => m.playbackUrl);
      if (j?.playbackUrl) {
        return { track: j, playable: true, playbackType: j.playbackType, source: "jamendo", url: j.playbackUrl };
      }
    } catch {}
  }

  if (lavalinkResult) return lavalinkResult;

  logger.warn({ stage: "resolve.unplayable", provider: track.provider, ms: Date.now() - started }, "No authorized playback source available");
  return {
    track,
    playable: false,
    playbackType: "none",
    source: track.provider,
    reason: "No authorized playback source available",
  };
}

/** The backup when Monochrome has no sound: NodeLink first, then Lavalink. */
async function tryLavalinkResolve(query: string, track?: NormalizedTrack, quality: AudioQuality = "auto"): Promise<PlaybackResolution | null> {
  const viaNodelink = nodelinkReady() ? await searchNode(nodelink, "nodelink", query, track, quality) : null;
  return viaNodelink ?? (await searchNode(lavalink, "lavalink", query, track, quality));
}

async function searchNode(node: Pick<typeof lavalink, "loadTracks">, name: "nodelink" | "lavalink", query: string, track: NormalizedTrack | undefined, quality: AudioQuality): Promise<PlaybackResolution | null> {
  // Prefer ytsearch. Only fall back when the source actually fails/unavailable.
  const prefixes = ["ytsearch:", "ytmsearch:", "scsearch:"];
  for (const prefix of prefixes) {
    try {
      const identifier = `${prefix}${query}`;
      logger.info({ stage: "resolve.lavalink.loadTracks", node: name, prefix, queryLen: query.length }, "Resolving via Lavalink search");
      const result = await node.loadTracks(identifier);
      const loadType = result?.loadType;
      logger.info({ stage: "resolve.lavalink.result", prefix, loadType, dataCount: Array.isArray(result?.data) ? result.data.length : (result?.data?.tracks?.length ?? (result?.data ? 1 : 0)) }, "Lavalink loadTracks result");

      if (loadType === "error") {
        logger.warn({ stage: "resolve.lavalink.error", prefix, message: result?.data?.message || result?.data?.cause }, "Lavalink search source error");
        continue;
      }
      if (loadType === "empty") continue;

      const picked = pickLavalinkTrack(result);
      if (!picked) continue;

      const info = picked.info || {};
      const pickedTrack = track ?? {
        title: info.title || query,
        artist: info.author || null,
        artwork: info.artworkUrl || null,
        duration: info.length ? Math.round(info.length / 1000) : undefined,
      };

      // Desktop playback uses HTML <audio>, so prefer a direct browser-playable URL.
      if (info.uri && /youtube\.com|youtu\.be/i.test(info.uri)) {
        try {
          const { resolveYouTubeAudio } = await import("../providers/youtubeStream.js");
          const audioUrl = await resolveYouTubeAudio(info.uri, quality);
          if (audioUrl) {
            logger.info({ stage: "resolve.lavalink.youtube_audio_ok", node: name, prefix, title: info.title || query }, "Resolved Lavalink result to direct audio URL");
            return {
              track: pickedTrack,
              playable: true,
              playbackType: "full",
              source: `${name}->youtube`,
              url: audioUrl,
              lavalink: { loadType, track: picked.encoded, info },
            };
          }
          logger.warn({ stage: "resolve.lavalink.youtube_audio_missing", prefix, title: info.title || query }, "YouTube audio URL extraction failed");
        } catch (err) {
          logger.warn({ stage: "resolve.lavalink.youtube_audio_error", prefix, message: err instanceof Error ? err.message : String(err) }, "YouTube audio resolution error");
        }
      }

      // Fallback: return encoded Lavalink track (usable by Lavalink player endpoints, not HTML <audio>).
      logger.info({ stage: "resolve.lavalink.encoded_only", node: name, prefix, title: info.title || query }, "Returning Lavalink encoded track without browser URL");
      return {
        track: pickedTrack,
        playable: true,
        playbackType: "lavalink",
        source: name,
        lavalink: { loadType, track: picked.encoded, info },
      };
    } catch (err) {
      logger.warn({ stage: "resolve.lavalink.exception", prefix, message: err instanceof Error ? err.message : String(err) }, "Lavalink resolve attempt failed");
      if (name === "nodelink") return null; // it's down, so don't try its other searches
      // try next prefix
    }
  }
  return null;
}

function pickLavalinkTrack(result: any): any | null {
  if (!result) return null;
  if (result.loadType === "track" && result.data?.encoded) return result.data;
  if (result.loadType === "search" && Array.isArray(result.data) && result.data[0]?.encoded) return result.data[0];
  if (result.loadType === "playlist" && Array.isArray(result.data?.tracks) && result.data.tracks[0]?.encoded) return result.data.tracks[0];
  return null;
}
