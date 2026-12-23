import { env } from "../config/env.js";
import { cleanArtistName } from "../services/artistName.js";
import type {
    MusicProvider,
    NormalizedAlbumDetails,
    NormalizedArtistDetails,
    NormalizedTrack,
} from "./types.js";

const BASE = "https://api.jamendo.com/v3.0";

async function jamendo(
    path: string,
    params: Record<string, string | number | undefined>,
) {
    const url = new URL(`${BASE}${path}`);
    url.searchParams.set("client_id", env.jamendo.clientId);
    url.searchParams.set("format", "json");
    for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }
    const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Jamendo ${path} failed: ${res.status}`);
    const json = (await res.json()) as any;
    if (json?.headers?.status === "failed")
        throw new Error(json?.headers?.error_message || "Jamendo error");
    return json;
}

function mapTrack(t: any): NormalizedTrack {
    const streamUrl = t.audio || null;
    return {
        id: `jamendo:${t.id}`,
        provider: "jamendo",
        title: t.name || "Untitled",
        artist: {
            id: String(t.artist_id ?? ""),
            name: cleanArtistName(t.artist_name, t.name) || "Unknown Artist",
        },
        album: {
            id: t.album_id ? String(t.album_id) : null,
            title: t.album_name || null,
            artwork: t.album_image || t.image || null,
        },
        duration: Number(t.duration) || 0,
        artwork: t.album_image || t.image || null,
        isPlayable: Boolean(streamUrl),
        playbackType: streamUrl ? "full" : "none",
        playbackUrl: streamUrl,
        sourceUrl: t.shareurl || t.shorturl || null,
        isrc: t.isrc || null,
        genre: t.musicinfo?.tags?.genres?.[0] || null,
        tags: Array.isArray(t.musicinfo?.tags?.genres)
            ? t.musicinfo.tags.genres
            : [],
        attribution: t.artist_name
            ? `Music by ${t.artist_name} on Jamendo`
            : "Music from Jamendo",
        license: t.license_ccurl || null,
    };
}

function mapArtist(a: any): NormalizedArtistDetails {
    return {
        id: `jamendo:${a.id}`,
        provider: "jamendo",
        name: cleanArtistName(a.name) || "Unknown Artist",
        artwork: a.image || null,
        website: a.website || null,
        sourceUrl: a.shareurl || null,
    };
}

function mapAlbum(a: any): NormalizedAlbumDetails {
    return {
        id: `jamendo:${a.id}`,
        provider: "jamendo",
        title: a.name || "Unknown Album",
        artwork: a.image || null,
        releaseDate: a.releasedate || null,
        artist: {
            id: String(a.artist_id ?? ""),
            name: cleanArtistName(a.artist_name, a.name) || "Unknown Artist",
        },
        sourceUrl: a.shareurl || null,
    };
}

export const jamendoProvider: MusicProvider = {
    id: "jamendo",
    name: "Jamendo",
    async searchTracks(query, limit = 20, offset = 0) {
        const json = await jamendo("/tracks/", {
            search: query,
            limit,
            offset,
            imagesize: 500,
            audioformat: "mp32",
            include: "musicinfo",
        });
        return (json.results || []).map(mapTrack);
    },
    async searchArtists(query, limit = 20, offset = 0) {
        const json = await jamendo("/artists/", {
            namesearch: query,
            limit,
            offset,
            imagesize: 500,
        });
        return (json.results || []).map(mapArtist);
    },
    async searchAlbums(query, limit = 20, offset = 0) {
        const json = await jamendo("/albums/", {
            namesearch: query,
            limit,
            offset,
            imagesize: 500,
        });
        return (json.results || []).map(mapAlbum);
    },
    async getTrack(id) {
        const raw = id.replace(/^jamendo:/, "");
        const json = await jamendo("/tracks/", {
            id: raw,
            imagesize: 500,
            audioformat: "mp32",
            include: "musicinfo",
        });
        const t = (json.results || [])[0];
        return t ? mapTrack(t) : null;
    },
    async getArtist(id) {
        const raw = id.replace(/^jamendo:/, "");
        const json = await jamendo("/artists/", { id: raw, imagesize: 500 });
        const a = (json.results || [])[0];
        return a ? mapArtist(a) : null;
    },
    async getArtistTracks(id, limit = 20, offset = 0) {
        const raw = id.replace(/^jamendo:/, "");
        const json = await jamendo("/tracks/", {
            artist_id: raw,
            limit,
            offset,
            imagesize: 500,
            audioformat: "mp32",
            include: "musicinfo",
        });
        return (json.results || []).map(mapTrack);
    },
    async getArtistAlbums(id, limit = 20, offset = 0) {
        const raw = id.replace(/^jamendo:/, "");
        const json = await jamendo("/albums/", {
            artist_id: raw,
            limit,
            offset,
            imagesize: 500,
        });
        return (json.results || []).map(mapAlbum);
    },
    async getAlbum(id) {
        const raw = id.replace(/^jamendo:/, "");
        const json = await jamendo("/albums/", { id: raw, imagesize: 500 });
        const a = (json.results || [])[0];
        return a ? mapAlbum(a) : null;
    },
    async getAlbumTracks(id, limit = 50, offset = 0) {
        const raw = id.replace(/^jamendo:/, "");
        const json = await jamendo("/tracks/", {
            album_id: raw,
            limit,
            offset,
            imagesize: 500,
            audioformat: "mp32",
            include: "musicinfo",
        });
        return (json.results || []).map(mapTrack);
    },
    async resolvePlayback(track) {
        if (track.playbackUrl)
            return {
                url: track.playbackUrl,
                type: track.playbackType,
                duration: track.duration,
            };
        const full = await this.getTrack!(track.id);
        if (full?.playbackUrl)
            return {
                url: full.playbackUrl,
                type: full.playbackType,
                duration: full.duration,
            };
        return null;
    },
    async health() {
        try {
            await jamendo("/tracks/", { limit: 1 });
            return { online: true };
        } catch (err) {
            return {
                online: false,
                detail:
                    err instanceof Error ? err.message : "Jamendo unreachable",
            };
        }
    },
};
