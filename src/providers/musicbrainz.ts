import { cleanArtistName } from "../services/artistName.js";
import type {
    MusicProvider,
    NormalizedAlbumDetails,
    NormalizedArtistDetails,
    NormalizedTrack,
} from "./types.js";

const BASE = "https://musicbrainz.org/ws/2";
const UA =
    "Vira/0.4 (https://vira.wtf; https://github.com/viramusic/vira-api)";

async function mb(
    path: string,
    params: Record<string, string | number | undefined>,
) {
    const url = new URL(`${BASE}${path}`);
    url.searchParams.set("fmt", "json");
    for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
    }
    const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`MusicBrainz ${path} failed: ${res.status}`);
    return (await res.json()) as any;
}

function artistCredit(rec: any): string {
    if (Array.isArray(rec["artist-credit"])) {
        return (
            rec["artist-credit"]
                .map((a: any) => `${a.name || ""}${a.joinphrase || ""}`)
                .join("") || "Unknown Artist"
        );
    }
    return rec.artist || "Unknown Artist";
}

function mapRecording(r: any): NormalizedTrack {
    const release = r.releases?.[0];
    return {
        id: `musicbrainz:${r.id}`,
        provider: "musicbrainz",
        title: r.title || "Untitled",
        artist: {
            id: r["artist-credit"]?.[0]?.artist?.id || "",
            name: cleanArtistName(artistCredit(r), r.title),
        },
        album: {
            id: release?.id || null,
            title: release?.title || null,
            artwork: release?.id
                ? `https://coverartarchive.org/release/${release.id}/front-250`
                : null,
        },
        duration: r.length ? Math.round(r.length / 1000) : 0,
        artwork: release?.id
            ? `https://coverartarchive.org/release/${release.id}/front-250`
            : null,
        isPlayable: false,
        playbackType: "none",
        playbackUrl: null,
        sourceUrl: `https://musicbrainz.org/recording/${r.id}`,
        isrc: r.isrcs?.[0] || null,
        tags: Array.isArray(r.tags)
            ? r.tags.map((t: any) => t.name).slice(0, 8)
            : [],
        attribution: "Metadata from MusicBrainz",
    };
}

function mapArtist(a: any): NormalizedArtistDetails {
    return {
        id: `musicbrainz:${a.id}`,
        provider: "musicbrainz",
        name: cleanArtistName(a.name) || "Unknown Artist",
        country: a.country || null,
        disambiguation: a.disambiguation || null,
        sourceUrl: `https://musicbrainz.org/artist/${a.id}`,
    };
}

function mapReleaseGroup(rg: any): NormalizedAlbumDetails {
    return {
        id: `musicbrainz:${rg.id}`,
        provider: "musicbrainz",
        title: rg.title || "Unknown Album",
        artwork: rg.id
            ? `https://coverartarchive.org/release-group/${rg.id}/front-250`
            : null,
        releaseDate: rg["first-release-date"] || null,
        artist: {
            id: rg["artist-credit"]?.[0]?.artist?.id || "",
            name: cleanArtistName(artistCredit(rg), rg.title),
        },
        sourceUrl: `https://musicbrainz.org/release-group/${rg.id}`,
    };
}

export const musicBrainzProvider: MusicProvider = {
    id: "musicbrainz",
    name: "MusicBrainz",
    async searchTracks(query, limit = 20, offset = 0) {
        const json = await mb("/recording", {
            query,
            limit,
            offset,
            inc: "artist-credits+releases+isrcs",
        });
        return (json.recordings || []).map(mapRecording);
    },
    async searchArtists(query, limit = 20, offset = 0) {
        const json = await mb("/artist", { query, limit, offset });
        return (json.artists || []).map(mapArtist);
    },
    async searchAlbums(query, limit = 20, offset = 0) {
        const json = await mb("/release-group", {
            query,
            limit,
            offset,
            inc: "artist-credits",
        });
        return (json["release-groups"] || []).map(mapReleaseGroup);
    },
    async getTrack(id) {
        const raw = id.replace(/^musicbrainz:/, "");
        const json = await mb(`/recording/${raw}`, {
            inc: "artist-credits+releases+isrcs+tags",
        });
        return json?.id ? mapRecording(json) : null;
    },
    async getArtist(id) {
        const raw = id.replace(/^musicbrainz:/, "");
        const json = await mb(`/artist/${raw}`, {});
        return json?.id ? mapArtist(json) : null;
    },
    async getAlbum(id) {
        const raw = id.replace(/^musicbrainz:/, "");
        const json = await mb(`/release-group/${raw}`, {
            inc: "artist-credits",
        });
        return json?.id ? mapReleaseGroup(json) : null;
    },
    async health() {
        try {
            await mb("/recording", { query: "test", limit: 1 });
            return { online: true };
        } catch (err) {
            return {
                online: false,
                detail:
                    err instanceof Error
                        ? err.message
                        : "MusicBrainz unreachable",
            };
        }
    },
};
