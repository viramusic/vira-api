import { lavalink } from "../lavalink/client.js";
import { cleanArtistName } from "../services/artistName.js";
import type { MusicProvider, NormalizedTrack } from "./types.js";

export function mapLavalinkTrack(t: any, index: number): NormalizedTrack {
    const info = t?.info || {};
    const encoded = t?.encoded || null;
    const identifier = info.identifier || encoded || String(index);
    return {
        id: `lavalink:${identifier}`,
        provider: "lavalink",
        title: info.title || "Unknown Title",
        artist: {
            id: "",
            name: cleanArtistName(info.author || "Unknown Artist", info.title),
        },
        album: {
            id: null,
            title: info.albumName || null,
            artwork: info.artworkUrl || null,
        },
        duration: info.length ? Math.round(info.length / 1000) : 0,
        artwork: info.artworkUrl || null,
        isPlayable: Boolean(encoded),
        playbackType: encoded ? "lavalink" : "none",
        playbackUrl: null,
        lavalinkEncoded: encoded,
        sourceUrl: info.uri || null,
        isrc: info.isrc || null,
        attribution: "Resolved via Lavalink",
    };
}

function pickSearchPrefix(): string[] {
    // Prefer youtube/ytm based on discovered sources; fall back safely.
    const sources: string[] = lavalink.info?.sourceManagers || [];
    const prefixes: string[] = [];
    if (sources.includes("youtube")) prefixes.push("ytsearch:");
    if (sources.includes("spotify")) prefixes.push("spsearch:");
    if (sources.includes("soundcloud")) prefixes.push("scsearch:");
    if (sources.includes("youtube")) prefixes.push("ytmsearch:");
    if (prefixes.length === 0) prefixes.push("ytsearch:", "scsearch:");
    return prefixes;
}

export const lavalinkProvider: MusicProvider = {
    id: "lavalink",
    name: "Lavalink",
    async searchTracks(query, limit = 20) {
        const prefixes = pickSearchPrefix();
        for (const prefix of prefixes) {
            try {
                const result = await lavalink.loadTracks(`${prefix}${query}`);
                if (
                    result?.loadType === "search" &&
                    Array.isArray(result.data)
                ) {
                    return result.data.slice(0, limit).map(mapLavalinkTrack);
                }
                if (result?.loadType === "track" && result.data) {
                    return [mapLavalinkTrack(result.data, 0)];
                }
                if (
                    result?.loadType === "playlist" &&
                    Array.isArray(result.data?.tracks)
                ) {
                    return result.data.tracks
                        .slice(0, limit)
                        .map(mapLavalinkTrack);
                }
                // empty/error -> try next prefix
            } catch {
                // try next prefix
            }
        }
        return [];
    },
    async resolvePlayback(track) {
        if (track.lavalinkEncoded)
            return {
                url: track.lavalinkEncoded,
                type: "lavalink",
                duration: track.duration,
            };
        return null;
    },
    async health() {
        const h = await lavalink.health();
        return {
            online: Boolean(h.online),
            detail: h.sessionReady ? "session ready" : h.detail || "not ready",
        };
    },
};
