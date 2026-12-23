import { env } from "../config/env.js";
import { logger } from "../config/logger.js";
import { cleanArtistName } from "../services/artistName.js";
import type { MusicProvider, NormalizedTrack, PlaybackType } from "./types.js";

type MCSession = { token: string; expires: number };

let sessionCache: MCSession | null = null;
let sessionInflight: Promise<MCSession> | null = null;

function configured() {
    return Boolean(
        env.monochrome.apiKey && env.monochrome.apiKey.startsWith("mk."),
    );
}

async function getSession(force = false): Promise<MCSession> {
    if (!configured()) throw new Error("Monochrome API key not configured");
    const now = Math.floor(Date.now() / 1000);
    if (!force && sessionCache && sessionCache.expires - 60 > now)
        return sessionCache;
    if (!force && sessionInflight) return sessionInflight;

    sessionInflight = (async () => {
        const res = await fetch(`${env.monochrome.apiBase}/session`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ key: env.monochrome.apiKey }),
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(
                `Monochrome session failed (${res.status})${text ? `: ${text.slice(0, 120)}` : ""}`,
            );
        }
        const json = (await res.json()) as any;
        if (!json?.session) throw new Error("Monochrome session missing");
        sessionCache = {
            token: String(json.session),
            expires: Number(json.expires) || now + 3600,
        };
        logger.info(
            { stage: "monochrome.session.ok", expires: sessionCache.expires },
            "Monochrome session ready",
        );
        return sessionCache;
    })().finally(() => {
        sessionInflight = null;
    });

    return sessionInflight;
}

async function mcFetch(
    path: string,
    init?: RequestInit,
    retry = true,
): Promise<Response> {
    const s = await getSession(false);
    const url = new URL(`${env.monochrome.apiBase}${path}`);
    url.searchParams.set("s", s.token);
    const res = await fetch(url, {
        ...init,
        headers: { ...(init?.headers || {}) },
        signal: init?.signal ?? AbortSignal.timeout(15_000),
    });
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
    const artistName =
        t.artistNames?.[0] ||
        t.artists?.[0]?.name ||
        t.artists?.[0]?.displayName ||
        "Unknown Artist";
    const artistId =
        t.artistIds?.[0] ||
        t.artists?.[0]?.id ||
        t.artists?.[0]?.artistId ||
        artistName;
    const artwork = artUrl(t.artwork) || artUrl(t.albumArt) || null;
    return {
        id: `monochrome:${id}`,
        provider: "monochrome",
        title: t.title || "Untitled",
        artist: {
            id: String(artistId),
            name: cleanArtistName(String(artistName), t.title),
            artwork,
        },
        album: {
            id: t.releaseId ? String(t.releaseId) : null,
            title: t.albumTitle || null,
            artwork,
        },
        // Monochrome gives milliseconds; the app expects seconds.
        duration: Math.round(
            (Number(t.duration) || 0) / (Number(t.duration) > 36000 ? 1000 : 1),
        ),
        artwork,
        isPlayable: t.playable !== false,
        playbackType: "full",
        sourceUrl: undefined,
        isrc: t.isrc || null,
        explicit: t.explicit === true,
        attribution: "Monochrome",
    };
}

const songKey = (t: { title: string; artist: { name: string } }) =>
    `${t.title}|${t.artist.name}`
        .toLowerCase()
        .replace(/\s*[([]feat[^)\]]*[)\]]/g, "")
        .replace(/[^a-z0-9|]+/g, "");
const isDjMix = (t: NormalizedTrack) =>
    /\bdj mix\b|\[mixed\]|\(mixed\)/i.test(
        `${t.title} ${t.album?.title || ""}`,
    );

/**
 * Monochrome lists the explicit and clean releases of a song, plus DJ-mix copies, as separate tracks.
 * Keep the order, but put DJ mixes last and drop a clean copy when the explicit one is in the results.
 */
export function rankVersions(tracks: NormalizedTrack[]): NormalizedTrack[] {
    const explicitKeys = new Set(
        tracks.filter((t) => t.explicit && !isDjMix(t)).map(songKey),
    );
    const kept = tracks.filter(
        (t) => t.explicit || isDjMix(t) || !explicitKeys.has(songKey(t)),
    );
    return [...kept.filter((t) => !isDjMix(t)), ...kept.filter(isDjMix)];
}

/**
 * Finds another playable release of a song: used when a track has no stream, or to swap a clean copy
 * for the explicit one. Returns the stream of the best match, or null.
 */
export async function resolveAlternateVersion(
    query: string,
    want: {
        title: string;
        artist: string;
        skipId?: string;
        preferExplicit?: boolean;
    },
    quality?: string,
): Promise<{ id: string; stream: any } | null> {
    const results = await monochromeProvider
        .searchTracks(query, 12, 0)
        .catch(() => [] as NormalizedTrack[]);
    const key = songKey({ title: want.title, artist: { name: want.artist } });
    const titleKey = key.split("|")[0];
    const candidates = (await Promise.resolve(results))
        .filter((t) => t.id !== want.skipId && !isDjMix(t))
        .filter(
            (t) => songKey(t) === key || songKey(t).split("|")[0] === titleKey,
        )
        .sort(
            (a, b) =>
                Number(Boolean(b.explicit) && want.preferExplicit !== false) -
                Number(Boolean(a.explicit) && want.preferExplicit !== false),
        );
    for (const c of candidates.slice(0, 4)) {
        const raw = c.id.replace(/^monochrome:/, "");
        const stream = await monochromeProvider
            .resolveByTrackId(raw, quality)
            .catch(() => null);
        if (stream?.url) return { id: c.id, stream };
    }
    return null;
}

/** Search results as Monochrome gives them, with the clean copies still in. */
export async function searchAllVersions(
    query: string,
    limit = 25,
): Promise<NormalizedTrack[]> {
    if (!configured()) return [];
    const res = await mcFetch(
        `/catalog/search/tracks?q=${encodeURIComponent(query)}&limit=${Math.min(limit, 50)}`,
    );
    if (!res.ok) {
        logger.warn(
            { stage: "monochrome.search.error", status: res.status },
            "Monochrome search failed",
        );
        return [];
    }
    const json = (await res.json()) as any;
    const items = Array.isArray(json?.tracks) ? json.tracks : [];
    return items.map(mapTrack).filter(Boolean) as NormalizedTrack[];
}

function normalizeQuality(q?: string): "lossless" | "high" | "low" {
    if (q === "lossless") return "lossless";
    if (q === "high") return "high";
    return "high"; // auto defaults to high
}

export const monochromeProvider: MusicProvider & {
    resolveByTrackId: (id: string, quality?: string) => Promise<any | null>;
} = {
    id: "monochrome",
    name: "Monochrome",

    async searchTracks(query, limit = 20, offset = 0) {
        return rankVersions(await searchAllVersions(query, limit)).slice(
            offset,
            offset + limit,
        );
    },

    async getTrack(id) {
        if (!configured()) return null;
        const raw = id.replace(/^monochrome:/, "");
        const res = await mcFetch(`/catalog/tracks/${encodeURIComponent(raw)}`);
        if (!res.ok) return null;
        const json = (await res.json()) as any;
        return mapTrack(json?.track || json);
    },

    async resolvePlayback(track) {
        const raw = track.id.replace(/^monochrome:/, "");
        const result = await this.resolveByTrackId(raw, "high");
        if (!result?.url) return null;
        return {
            url: result.url,
            type: "full" as PlaybackType,
            duration: track.duration,
        };
    },

    async resolveByTrackId(rawId: string, quality?: string) {
        if (!configured()) return null;
        const q = normalizeQuality(quality);
        const res = await mcFetch(
            `/v2/play/${encodeURIComponent(rawId)}?q=${encodeURIComponent(q)}`,
        );
        if (res.status === 404) return null;
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            logger.warn(
                {
                    stage: "monochrome.play.error",
                    status: res.status,
                    body: text.slice(0, 200),
                },
                "Monochrome play resolve failed",
            );
            return null;
        }
        const json = (await res.json()) as any;
        const url =
            typeof json?.url === "string"
                ? json.url.startsWith("http")
                    ? json.url
                    : `${env.monochrome.apiBase}${json.url}`
                : null;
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
        if (!configured())
            return { online: false, detail: "API key not configured" };
        try {
            await getSession();
            return { online: true };
        } catch (err) {
            return {
                online: false,
                detail: err instanceof Error ? err.message : "session error",
            };
        }
    },
};
