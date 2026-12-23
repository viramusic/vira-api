import { cached } from "../cache/cache.js";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";

export interface LyricLine {
    time: number; // seconds
    text: string;
}

export interface LyricsResult {
    plainLyrics: string | null;
    syncedLyrics: LyricLine[] | null;
    source: "lrclib" | "lrc.red" | "lyrics.ovh";
    instrumental?: boolean;
    color?: string | null;
}

export type LyricsQuery = {
    title: string;
    artist: string;
    album?: string | null;
    duration?: number | null;
    isrc?: string | null;
};

const CLIENT_ID = "Vira (https://vira.wtf; support@vira.wtf)";
const REQUEST_TIMEOUT_MS = 8000;
const DAY = 24 * 60 * 60;

function parseLrc(lrc: string): LyricLine[] {
    const lines: LyricLine[] = [];
    // Supports [mm:ss.xx] or [mm:ss.xxx] and multiple tags per line.
    // Also strip enhanced word-timing tags like <00:19.76> (lrc.red format).
    const tagRe = /\[(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]/g;
    const wordTagRe = /<\d{2}:\d{2}(?:\.\d{1,3})?>/g;
    for (const raw of lrc.split(/\r?\n/)) {
        const text = raw.replace(tagRe, "").replace(wordTagRe, "").trim();
        let match: RegExpExecArray | null;
        const times: number[] = [];
        tagRe.lastIndex = 0;
        while ((match = tagRe.exec(raw)) !== null) {
            const min = Number(match[1]);
            const sec = Number(match[2]);
            const fracStr = match[3] ?? "0";
            const frac = Number(fracStr) / (fracStr.length === 3 ? 1000 : 100);
            times.push(min * 60 + sec + frac);
        }
        if (times.length === 0) continue;
        for (const time of times) {
            lines.push({ time, text });
        }
    }
    lines.sort((a, b) => a.time - b.time);
    // Remove empty leading/trailing artifacts but keep intentional blank lines if timed.
    return lines.filter(
        (l, i) => !(l.text === "" && (i === 0 || i === lines.length - 1)),
    );
}

const cooldownUntil = new Map<string, number>();

function coolingDown(provider: string): boolean {
    return (cooldownUntil.get(provider) ?? 0) > Date.now();
}

/** Honor Retry-After instead of hammering a provider that asked us to slow down. */
function noteRateLimit(provider: string, res: Response) {
    if (res.status !== 429 && res.status !== 503) return;
    const retryAfter = Number(res.headers.get("retry-after"));
    const seconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 5;
    const wait = seconds * 1000 * (1 + Math.random() * 0.3);
    cooldownUntil.set(provider, Date.now() + wait);
    logger.warn(
        {
            stage: "lyrics.rate_limited",
            provider,
            retryAfter: seconds,
        },
        "Lyrics provider rate limited; pausing it",
    );
}

function lrclibHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
        "User-Agent": CLIENT_ID,
    };
    if (env.lyrics.lrclibApiKey) headers["Lrclib-Api-Key"] = env.lyrics.lrclibApiKey;
    return headers;
}

async function providerFetch(
    provider: string,
    url: string,
    headers: Record<string, string>,
): Promise<Response | null> {
    if (coolingDown(provider)) return null;
    const res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    noteRateLimit(provider, res);
    if (res.status === 401) {
        logger.warn(
            { stage: "lyrics.auth_error", provider },
            "Lyrics provider rejected client credentials",
        );
    }
    return res;
}

async function fetchJson<T>(
    provider: string,
    url: string,
    headers: Record<string, string>,
): Promise<T | null> {
    const res = await providerFetch(provider, url, headers);
    if (!res || res.status === 404 || !res.ok) return null;
    const type = res.headers.get("content-type") || "";
    if (!type.includes("json")) return null;
    return (await res.json()) as T;
}

async function fetchText(
    provider: string,
    url: string,
    headers: Record<string, string>,
): Promise<string | null> {
    const res = await providerFetch(provider, url, headers);
    if (!res || res.status === 404 || !res.ok) return null;
    const type = res.headers.get("content-type") || "";
    if (type.includes("html")) return null;
    return await res.text();
}

const ISRC = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/;

/** "Blinding Lights (feat. X) - Remastered" → "blinding lights", for comparing titles from different services. */
const plainTitle = (t: string) =>
    t
        .toLowerCase()
        .replace(/\s*[([].*?[)\]]/g, "")
        .replace(/\s+-\s+.*$/, "")
        .replace(/\bfeat\.?.*$/, "")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
const words = (t: string) =>
    new Set(
        t
            .toLowerCase()
            .split(/[^\p{L}\p{N}]+/u)
            .filter((w) => w.length > 1),
    );

const lrcRedHeaders = () => ({
    "User-Agent": CLIENT_ID,
    "X-Client-ID": CLIENT_ID,
});

async function lrcRedByIsrc(
    isrc: string,
    color: string | null = null,
): Promise<LyricsResult | null> {
    const lrc = await fetchText(
        "lrc.red",
        `https://lrc.red/s/${encodeURIComponent(isrc)}.lrc`,
        lrcRedHeaders(),
    );
    const synced = lrc ? parseLrc(lrc) : [];
    return synced.length > 0
        ? {
              plainLyrics: null,
              syncedLyrics: synced,
              instrumental: false,
              source: "lrc.red",
              color,
          }
        : null;
}

/** lrc.red: the exact recording by ISRC when we know it, otherwise a search that only accepts the same song. */
async function fetchLrcRed(track: LyricsQuery): Promise<LyricsResult | null> {
    if (track.isrc && ISRC.test(track.isrc)) {
        const exact = await lrcRedByIsrc(track.isrc);
        if (exact) return exact;
    }
    const search = await fetchJson<any>(
        "lrc.red",
        `https://lrc.red/search.json?q=${encodeURIComponent(`${track.title} ${track.artist}`.trim())}`,
        lrcRedHeaders(),
    );
    const hits: any[] = Array.isArray(search?.hits) ? search.hits : [];
    const title = plainTitle(track.title);
    const artists = words(track.artist);
    const target = track.duration || 0;
    const best = hits
        .filter((h) => {
            const t = plainTitle(String(h.title || ""));
            const sameTitle =
                !!title &&
                (t === title || t.startsWith(title) || title.startsWith(t));
            const sameArtist =
                artists.size === 0 ||
                [...words(String(h.artist || ""))].some((w) =>
                    artists.has(w),
                );
            const dur = Number(h.duration) || 0;
            const sameLength = !target || !dur || Math.abs(dur - target) <= 8;
            return (
                sameTitle &&
                sameArtist &&
                sameLength &&
                ISRC.test(String(h.isrc || ""))
            );
        })
        .sort(
            (a, b) =>
                Math.abs((Number(a.duration) || 0) - target) -
                Math.abs((Number(b.duration) || 0) - target),
        )[0];
    return best ? await lrcRedByIsrc(best.isrc, best.color ?? null) : null;
}

/**
 * LRCLIB's `/api/search` is the primary lookup. `/api/get` misses too often because it requires
 * an exact duration match, while search still returns records we can score by synced lyrics and length.
 */
async function fetchLrclib(track: LyricsQuery): Promise<LyricsResult | null> {
    const search = new URLSearchParams({
        track_name: track.title,
        artist_name: track.artist,
    });
    const results = await fetchJson<any[]>(
        "lrclib",
        `https://lrclib.net/api/search?${search.toString()}`,
        lrclibHeaders(),
    );
    if (!Array.isArray(results) || results.length === 0) return null;

    const target = Math.round(track.duration || 0);
    const scored = results
        .filter((r) => r && (r.instrumental || r.syncedLyrics || r.plainLyrics))
        .map((r) => {
            const dur = Number(r.duration) || 0;
            const durScore =
                target > 0 && dur > 0 ? Math.abs(dur - target) : 999;
            // Prefer synced lyrics, then the closest duration.
            const hasSynced = r.syncedLyrics ? 0 : 1;
            return { r, score: hasSynced * 10000 + durScore };
        })
        .sort((a, b) => a.score - b.score);
    const best = scored[0]?.r;
    if (!best) return null;

    const synced = best.syncedLyrics ? parseLrc(String(best.syncedLyrics)) : null;
    return {
        plainLyrics: best.plainLyrics ?? null,
        syncedLyrics: synced && synced.length > 0 ? synced : null,
        instrumental: Boolean(best.instrumental),
        source: "lrclib",
    };
}

/** lyrics.ovh: plain lyrics only, the last thing tried. */
async function fetchLyricsOvh(track: LyricsQuery): Promise<LyricsResult | null> {
    const artist = (track.artist || "")
        .split(/,| & | feat\.? | ft\.? /i)[0]
        .trim();
    const title = (track.title || "")
        .replace(/\s*[([](feat|ft|with)\.?[^)\]]*[)\]]/gi, "")
        .trim();
    if (!artist || !title) return null;
    const text = await fetchText(
        "lyrics.ovh",
        `https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`,
        { "User-Agent": CLIENT_ID },
    ).catch(() => null);
    if (!text) return null;
    let raw: string;
    try {
        const json = JSON.parse(text) as { lyrics?: string };
        raw = String(json.lyrics ?? "");
    } catch {
        return null;
    }
    const cleaned = raw
        .replace(/^Paroles de la chanson[^\n]*\n/i, "")
        .replace(/\r\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
    return cleaned
        ? {
              plainLyrics: cleaned,
              syncedLyrics: null,
              instrumental: false,
              source: "lyrics.ovh",
          }
        : null;
}

const found = (r: LyricsResult | null) =>
    !!(r && (r.instrumental || r.syncedLyrics?.length || r.plainLyrics));

async function lookupLyrics(track: LyricsQuery): Promise<LyricsResult | null> {
    // One source at a time: lrc.red (word-synced), then LRCLIB, then lyrics.ovh.
    for (const source of [fetchLrcRed, fetchLrclib, fetchLyricsOvh]) {
        const result = await source(track).catch(() => null);
        if (found(result)) return result;
    }
    return null;
}

function lyricsKey(track: LyricsQuery): string {
    const norm = (s: string | null | undefined) =>
        String(s || "")
            .trim()
            .toLowerCase()
            .replace(/\s+/g, " ");
    return [
        "lyrics:v1",
        norm(track.title),
        norm(track.artist),
        norm(track.album),
        Math.round(Number(track.duration) || 0),
        String(track.isrc || "").trim().toUpperCase(),
    ].join(":");
}

export async function getLyrics(track: LyricsQuery): Promise<LyricsResult | null> {
    const entry = await cached<{ result: LyricsResult | null }>(
        lyricsKey(track),
        {
            // Found lyrics rarely change; remember misses briefly so missing songs don't keep hammering providers.
            ttl: (value) => (value.result ? 7 * DAY : 5 * 60),
            keep: () => true,
        },
        async () => ({ result: await lookupLyrics(track) }),
    );
    return entry.result;
}
