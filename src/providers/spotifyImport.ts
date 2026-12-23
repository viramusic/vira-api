import { env } from "../config/env.js";
import { cleanArtistName } from "../services/artistName.js";

type SpotifyToken = { access_token: string; expires_at: number };
let tokenCache: SpotifyToken | null = null;

function getPlaylistId(input: string): string | null {
    const raw = input.trim();
    const m = raw.match(/open\.spotify\.com\/playlist\/([a-zA-Z0-9]+)/);
    if (m) return m[1];
    const m2 = raw.match(/spotify:playlist:([a-zA-Z0-9]+)/);
    if (m2) return m2[1];
    if (/^[a-zA-Z0-9]{16,}$/.test(raw)) return raw;
    return null;
}

async function getToken(): Promise<string> {
    if (tokenCache && Date.now() < tokenCache.expires_at - 30_000)
        return tokenCache.access_token;
    const id = env.spotify.clientId;
    const secret = env.spotify.clientSecret;
    if (!id || !secret || id.includes("YOUR_") || secret.includes("YOUR_")) {
        throw new Error(
            "Spotify credentials not configured (SPOTIFY_CLIENT_ID/SPOTIFY_CLIENT_SECRET)",
        );
    }
    const body = new URLSearchParams({ grant_type: "client_credentials" });
    const res = await fetch("https://accounts.spotify.com/api/token", {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`,
        },
        body,
        signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
            `Spotify auth failed (${res.status}): ${text.slice(0, 200)}`,
        );
    }
    const json = (await res.json()) as any;
    tokenCache = {
        access_token: String(json.access_token),
        expires_at: Date.now() + Number(json.expires_in || 3600) * 1000,
    };
    return tokenCache.access_token;
}

export interface ImportedPlaylistTrack {
    title: string;
    artist: string;
    album?: string;
    durationMs?: number;
    isrc?: string | null;
    spotifyId?: string;
    artwork?: string | null;
    sourceUrl?: string | null;
}

export interface ImportedPlaylist {
    id: string;
    name: string;
    description?: string | null;
    artwork?: string | null;
    owner?: string | null;
    tracks: ImportedPlaylistTrack[];
}

export async function importSpotifyPlaylist(
    urlOrId: string,
): Promise<ImportedPlaylist> {
    const playlistId = getPlaylistId(urlOrId);
    if (!playlistId) throw new Error("Invalid Spotify playlist URL or ID");

    // Fallback 1: public embed page scrape (works for public playlists without Spotify API access)
    try {
        const embed = await importSpotifyPlaylistViaEmbed(playlistId);
        if (embed.tracks.length > 0) return embed;
    } catch {
        // continue
    }

    const token = await getToken();
    const headers = { Authorization: `Bearer ${token}` };

    const playlistRes = await fetch(
        `https://api.spotify.com/v1/playlists/${encodeURIComponent(playlistId)}?fields=id,name,description,images,owner(display_name),tracks.total`,
        { headers, signal: AbortSignal.timeout(10_000) },
    );
    if (!playlistRes.ok) {
        const text = await playlistRes.text().catch(() => "");
        throw new Error(
            `Spotify playlist fetch failed (${playlistRes.status}): ${text.slice(0, 200)}`,
        );
    }
    const playlist = (await playlistRes.json()) as any;

    const tracks: ImportedPlaylistTrack[] = [];
    let next = `https://api.spotify.com/v1/playlists/${encodeURIComponent(playlistId)}/tracks?limit=100&fields=items(track(id,name,duration_ms,external_ids,isrc,album(name,images),artists(name))),next`;
    let guard = 0;
    while (next && guard < 10) {
        guard++;
        const res = await fetch(next, {
            headers,
            signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) {
            const text = await res.text().catch(() => "");
            throw new Error(
                `Spotify tracks fetch failed (${res.status}): ${text.slice(0, 200)}`,
            );
        }
        const page = (await res.json()) as any;
        for (const item of page.items || []) {
            const t = item?.track;
            if (!t || !t.name) continue;
            tracks.push({
                title: t.name,
                artist: Array.isArray(t.artists)
                    ? t.artists
                          .map((a: any) => a.name)
                          .filter(Boolean)
                          .join(", ")
                    : "Unknown Artist",
                album: t.album?.name || undefined,
                durationMs: Number(t.duration_ms) || undefined,
                isrc: t.external_ids?.isrc || null,
                spotifyId: t.id || undefined,
                artwork: t.album?.images?.[0]?.url || null,
                sourceUrl: t.id
                    ? `https://open.spotify.com/track/${t.id}`
                    : null,
            });
        }
        next = page.next || "";
    }

    return {
        id: playlist.id,
        name: playlist.name || "Imported Playlist",
        description: playlist.description || null,
        artwork: playlist.images?.[0]?.url || null,
        owner: playlist.owner?.display_name || null,
        tracks,
    };
}

async function importSpotifyPlaylistViaEmbed(
    playlistId: string,
): Promise<ImportedPlaylist> {
    const res = await fetch(
        `https://open.spotify.com/embed/playlist/${encodeURIComponent(playlistId)}`,
        {
            headers: {
                "User-Agent": "Mozilla/5.0",
                Accept: "text/html,application/xhtml+xml",
            },
            signal: AbortSignal.timeout(10_000),
        },
    );
    if (!res.ok) throw new Error(`Spotify embed fetch failed (${res.status})`);
    const html = await res.text();
    const m = html.match(
        /<script id="__NEXT_DATA__" type="application\/json">([\s\S]+?)<\/script>/,
    );
    if (!m) throw new Error("Spotify embed data not found");
    const json = JSON.parse(m[1]);
    const entity = json?.props?.pageProps?.state?.data?.entity;
    if (!entity) throw new Error("Spotify embed entity not found");

    const coverArt =
        entity?.coverArt?.sources?.[0]?.url ||
        entity?.visualIdentity?.image?.[0]?.url ||
        null;
    const trackList = Array.isArray(entity?.trackList) ? entity.trackList : [];
    const tracks: ImportedPlaylistTrack[] = trackList
        .map((t: any) => {
            const uri = String(t?.uri || "");
            const id = uri.startsWith("spotify:track:")
                ? uri.split(":").pop()
                : t?.id || undefined;
            return {
                title: t?.title || "Unknown Title",
                artist: t?.subtitle || "Unknown Artist",
                album: entity?.name || undefined,
                durationMs: Number(t?.duration) || undefined,
                isrc: null,
                spotifyId: id,
                artwork: coverArt,
                sourceUrl: id ? `https://open.spotify.com/track/${id}` : null,
            };
        })
        .filter(
            (t: ImportedPlaylistTrack) =>
                t.title && t.title !== "Unknown Title",
        );

    return {
        id: playlistId,
        name: entity?.name || "Imported Spotify Playlist",
        description: entity?.subtitle || null,
        artwork: coverArt,
        owner: null,
        tracks,
    };
}

export interface SpotifyPreviewItem {
    id: string;
    provider: "spotify";
    title: string;
    artist: string;
    album: string;
    duration: number;
    artwork: string | null;
    sourceUrl: string | null;
    isrc: string | null;
    spotifyId: string | null;
}

export interface SpotifyPreview {
    playlist: {
        id: string;
        name: string;
        description: string | null;
        artwork: string | null;
        owner: string | null;
        trackCount: number;
    };
    items: SpotifyPreviewItem[];
}

/**
 * Spotify playlist preview shared by the generic URL importer and the Spotify
 * endpoint. Lavalink (with a Spotify source manager) is tried first, then the
 * public embed page, then the Spotify Web API.
 */
export async function previewSpotifyPlaylist(
    input: string,
    loadTracks?: (url: string) => Promise<any>,
): Promise<SpotifyPreview> {
    if (loadTracks) {
        try {
            const loaded = await loadTracks(input);
            if (
                loaded?.loadType === "playlist" &&
                Array.isArray(loaded?.data?.tracks) &&
                loaded.data.tracks.length > 0
            ) {
                const plInfo = loaded.data.info || {};
                const items: SpotifyPreviewItem[] = loaded.data.tracks.map(
                    (t: any, i: number) => {
                        const info = t?.info || {};
                        const spotifyUri =
                            info.uri && /open\.spotify\.com\/track\//i.test(info.uri)
                                ? info.uri
                                : null;
                        return {
                            id: `spotifyimport:${plInfo?.name || "playlist"}:${i}:${info.identifier || info.title || i}`,
                            provider: "spotify",
                            title: info.title || "Unknown Title",
                            artist: cleanArtistName(info.author || "Unknown Artist", info.title),
                            album:
                                info.albumName ||
                                plInfo?.name ||
                                "Spotify Playlist",
                            duration: info.length
                                ? Math.round(info.length / 1000)
                                : 0,
                            artwork: info.artworkUrl || null,
                            sourceUrl: spotifyUri || info.uri || input,
                            isrc: info.isrc || null,
                            spotifyId: info.identifier || null,
                        };
                    },
                );
                return {
                    playlist: {
                        id: plInfo?.name || input,
                        name: plInfo?.name || "Imported Spotify Playlist",
                        description: "Imported from Spotify via Lavalink",
                        artwork: items[0]?.artwork || null,
                        owner: null,
                        trackCount: items.length,
                    },
                    items,
                };
            }
            if (loaded?.loadType === "track" && loaded?.data) {
                const info = loaded.data.info || {};
                const item: SpotifyPreviewItem = {
                    id: `spotifyimport:track:${info.identifier || info.title || "1"}`,
                    provider: "spotify",
                    title: info.title || "Unknown Title",
                    artist: cleanArtistName(info.author || "Unknown Artist", info.title),
                    album: info.albumName || "Spotify",
                    duration: info.length ? Math.round(info.length / 1000) : 0,
                    artwork: info.artworkUrl || null,
                    sourceUrl: info.uri || input,
                    isrc: info.isrc || null,
                    spotifyId: info.identifier || null,
                };
                return {
                    playlist: {
                        id: info.identifier || input,
                        name: info.title || "Imported Spotify Track",
                        description: "Imported from Spotify via Lavalink",
                        artwork: info.artworkUrl || null,
                        owner: null,
                        trackCount: 1,
                    },
                    items: [item],
                };
            }
        } catch {
            // fall back to the embed page / Web API
        }
    }

    const playlist = await importSpotifyPlaylist(input);
    const items: SpotifyPreviewItem[] = playlist.tracks.map((t, i) => ({
        id: `spotifyimport:${playlist.id}:${i}:${t.spotifyId || t.title}`,
        provider: "spotify",
        title: t.title,
        artist: t.artist,
        album: t.album || playlist.name,
        duration: t.durationMs ? Math.round(t.durationMs / 1000) : 0,
        artwork: t.artwork || playlist.artwork || null,
        sourceUrl: t.spotifyId
            ? `https://open.spotify.com/track/${t.spotifyId}`
            : (t.sourceUrl ?? null),
        isrc: t.isrc || null,
        spotifyId: t.spotifyId || null,
    }));
    return {
        playlist: {
            id: playlist.id,
            name: playlist.name,
            description: playlist.description ?? null,
            artwork: playlist.artwork ?? null,
            owner: playlist.owner ?? null,
            trackCount: items.length,
        },
        items,
    };
}
