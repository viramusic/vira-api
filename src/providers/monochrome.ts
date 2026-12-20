import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import type { MusicProvider, NormalizedTrack, PlaybackType } from "./types.js";

type MCSession = { token: string; expires: number };

let sessionCache: MCSession | null = null;
let sessionInflight: Promise<MCSession> | null = null;

function configured() {
  return Boolean(env.monochrome.apiKey && env.monochrome.apiKey.startsWith("mk."));
}

async function getSession(force = false): Promise<MCSession> {
  if (!configured()) throw new Error("Monochrome API key not configured");
  const now = Math.floor(Date.now() / 1000);
  if (!force && sessionCache && sessionCache.expires - 60 > now) return sessionCache;
  if (!force && sessionInflight) return sessionInflight;

  sessionInflight = (async () => {
    const res = await fetch(`${env.monochrome.apiBase}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: env.monochrome.apiKey }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Monochrome session failed (${res.status})${text ? `: ${text.slice(0, 120)}` : ""}`);
    }
    const json = await res.json() as any;
    if (!json?.session) throw new Error("Monochrome session missing");
    sessionCache = { token: String(json.session), expires: Number(json.expires) || (now + 3600) };
    logger.info({ stage: "monochrome.session.ok", expires: sessionCache.expires }, "Monochrome session ready");
    return sessionCache;
  })().finally(() => { sessionInflight = null; });

  return sessionInflight;
}

async function mcFetch(path: string, init?: RequestInit, retry = true): Promise<Response> {
  const s = await getSession(false);
  const url = new URL(`${env.monochrome.apiBase}${path}`);
  url.searchParams.set("s", s.token);
  const res = await fetch(url, { ...init, headers: { ...(init?.headers || {}) } });
  if (res.status === 401 && retry) {
    sessionCache = null;
    return mcFetch(path, init, false);
  }
  return res;
}

function artUrl(artwork: any): string | null {
  if (!artwork) return null;
  if (typeof artwork === "string") {
    if (artwork.startsWith("http")) return artwork;
    return `${env.monochrome.apiBase}${artwork.startsWith("/") ? "" : "/"}${artwork}`;
  }
  const path = artwork?.path || artwork?.url;
  if (typeof path === "string") {
    if (path.startsWith("http")) return path;
    return `${env.monochrome.apiBase}${path.startsWith("/") ? "" : "/"}${path}`;
  }
  return null;
}

function mapTrack(t: any): NormalizedTrack | null {
  if (!t) return null;
  const id = t.id || t.trackId;
  if (!id) return null;
  const artistName = t.artistNames?.[0] || t.artists?.[0]?.name || t.artists?.[0]?.displayName || "Unknown Artist";
  const artistId = t.artistIds?.[0] || t.artists?.[0]?.id || t.artists?.[0]?.artistId || artistName;
  const artwork = artUrl(t.artwork) || artUrl(t.albumArt) || null;
  return {
    id: `monochrome:${id}`,
    provider: "monochrome",
    title: t.title || "Untitled",
    artist: { id: String(artistId), name: String(artistName), artwork },
    album: { id: t.releaseId ? String(t.releaseId) : null, title: t.albumTitle || null, artwork },
    // Monochrome gives milliseconds; the app expects seconds.
    duration: Math.round((Number(t.duration) || 0) / (Number(t.duration) > 36000 ? 1000 : 1)),
    artwork,
    isPlayable: t.playable !== false,
    playbackType: "full",
    sourceUrl: undefined,
    isrc: t.isrc || null,
    attribution: "Monochrome",
  };
}

function normalizeQuality(q?: string): "lossless" | "high" | "low" {
  if (q === "lossless") return "lossless";
  if (q === "high") return "high";
  return "high"; // auto defaults to high
}

export const monochromeProvider: MusicProvider & { resolveByTrackId: (id: string, quality?: string) => Promise<any | null> } = {
  id: "monochrome",
  name: "Monochrome",

  async searchTracks(query, limit = 20, offset = 0) {
    if (!configured()) return [];
    const res = await mcFetch(`/catalog/search/tracks?q=${encodeURIComponent(query)}&limit=${Math.min(limit, 50)}`);
    if (!res.ok) {
      logger.warn({ stage: "monochrome.search.error", status: res.status }, "Monochrome search failed");
      return [];
    }
    const json = await res.json() as any;
    const items = Array.isArray(json?.tracks) ? json.tracks : [];
    return items.map(mapTrack).filter(Boolean).slice(offset, offset + limit) as NormalizedTrack[];
  },

  async getTrack(id) {
    if (!configured()) return null;
    const raw = id.replace(/^monochrome:/, "");
    const res = await mcFetch(`/catalog/tracks/${encodeURIComponent(raw)}`);
    if (!res.ok) return null;
    const json = await res.json() as any;
    return mapTrack(json?.track || json);
  },

  async resolvePlayback(track) {
    const raw = track.id.replace(/^monochrome:/, "");
    const result = await this.resolveByTrackId(raw, "high");
    if (!result?.url) return null;
    return { url: result.url, type: "full" as PlaybackType, duration: track.duration };
  },

  async resolveByTrackId(rawId: string, quality?: string) {
    if (!configured()) return null;
    const q = normalizeQuality(quality);
    const res = await mcFetch(`/v2/play/${encodeURIComponent(rawId)}?q=${encodeURIComponent(q)}`);
    if (res.status === 404) return null;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      logger.warn({ stage: "monochrome.play.error", status: res.status, body: text.slice(0, 200) }, "Monochrome play resolve failed");
      return null;
    }
    const json = await res.json() as any;
    const url = typeof json?.url === "string" ? (json.url.startsWith("http") ? json.url : `${env.monochrome.apiBase}${json.url}`) : null;
    if (!url) return null;
    return {
      url,
      rid: json.rid,
      exp: json.exp,
      quality: json.quality,
      lossless: Boolean(json.lossless),
      format: json.format || null,
      source: json.source || null,
    };
  },

  async health() {
    if (!configured()) return { online: false, detail: "API key not configured" };
    try {
      await getSession();
      return { online: true };
    } catch (err) {
      return { online: false, detail: err instanceof Error ? err.message : "session error" };
    }
  },
};
