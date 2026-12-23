import { cached } from "../cache/cache.js";
import { getProvidersByIds, providers } from "../providers/index.js";
import { lavalink } from "../lavalink/client.js";
import { mapLavalinkTrack } from "../providers/lavalink.js";
import { cleanArtistName, songTitleKey } from "./artistName.js";
import type {
    NormalizedTrack,
    NormalizedArtistDetails,
    NormalizedAlbumDetails,
} from "../providers/types.js";

function norm(s: string) {
    return s
        .toLowerCase()
        .normalize("NFKD")
        .replace(/[^\w\s]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

/** Providers name the same act differently ("Drake", "Drake - Topic", "DrakeVEVO"); make one result of them. */
function dedupeTracks(tracks: NormalizedTrack[]): NormalizedTrack[] {
    const seenIsrc = new Set<string>();
    const seenKey = new Set<string>();
    const out: NormalizedTrack[] = [];
    for (const raw of tracks) {
        const artist =
            cleanArtistName(raw.artist?.name, raw.title) ||
            raw.artist?.name ||
            "Unknown Artist";
        const t: NormalizedTrack =
            raw.artist?.name === artist
                ? raw
                : { ...raw, artist: { ...raw.artist, name: artist } };
        if (t.isrc) {
            const isrc = t.isrc.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
            if (isrc) {
                if (seenIsrc.has(isrc)) continue;
                seenIsrc.add(isrc);
            }
        }
        const key = `${norm(artist)}::${norm(songTitleKey(t.title, artist))}`;
        if (seenKey.has(key)) continue;
        seenKey.add(key);
        out.push(t);
    }
    return out;
}

async function withTimeout<T>(
    p: Promise<T>,
    ms: number,
    fallback: T,
): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            p,
            new Promise<T>((resolve) => {
                timer = setTimeout(() => resolve(fallback), ms);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const hasItems = (items: unknown[]) => items.length > 0;
const SEARCH_CACHE = { ttl: 30 * MINUTE, stale: 12 * HOUR, keep: hasItems };

export async function searchTracks(
    query: string,
    limit = 20,
    offset = 0,
    providerIds?: string[] | null,
) {
    const selected = getProvidersByIds(providerIds);
    const providerKey = selected
        .map((p) => p.id)
        .sort()
        .join(",");
    return cached(
        `search:v3:tracks:${providerKey}:${norm(query)}:${limit}:${offset}`,
        SEARCH_CACHE,
        async () => {
            const results = await Promise.all(
                selected.map((p) =>
                    withTimeout(
                        p
                            .searchTracks(query, limit, offset)
                            .catch(() => [] as NormalizedTrack[]),
                        8000,
                        [] as NormalizedTrack[],
                    ),
                ),
            );
            // Provider priority is array order
            return dedupeTracks(results.flat()).slice(0, limit);
        },
    );
}

export async function searchArtists(query: string, limit = 20, offset = 0) {
    return cached(
        `search:v3:artists:${norm(query)}:${limit}:${offset}`,
        SEARCH_CACHE,
        async () => {
            const results = await Promise.all(
                providers.map((p) =>
                    withTimeout(
                        (
                            p.searchArtists?.(query, limit, offset) ??
                            Promise.resolve([])
                        ).catch(() => [] as NormalizedArtistDetails[]),
                        8000,
                        [] as NormalizedArtistDetails[],
                    ),
                ),
            );
            const seen = new Set<string>();
            return results
                .flat()
                .map((a) => {
                    const name = cleanArtistName(a.name) || a.name;
                    return name === a.name ? a : { ...a, name };
                })
                .filter((a) => {
                    // The same act as each provider writes it; one entry, from the first provider that has it.
                    const k = norm(a.name);
                    if (seen.has(k)) return false;
                    seen.add(k);
                    return true;
                })
                .slice(0, limit);
        },
    );
}

export async function searchAlbums(query: string, limit = 20, offset = 0) {
    return cached(
        `search:v3:albums:${norm(query)}:${limit}:${offset}`,
        SEARCH_CACHE,
        async () => {
            const results = await Promise.all(
                providers.map((p) =>
                    withTimeout(
                        (
                            p.searchAlbums?.(query, limit, offset) ??
                            Promise.resolve([])
                        ).catch(() => [] as NormalizedAlbumDetails[]),
                        8000,
                        [] as NormalizedAlbumDetails[],
                    ),
                ),
            );
            const clean = (name: string | undefined) =>
                cleanArtistName(name) || name || "";
            const seen = new Set<string>();
            return results
                .flat()
                .map((a) => {
                    const name = clean(a.artist?.name);
                    return name === a.artist?.name
                        ? a
                        : { ...a, artist: { ...a.artist, name } };
                })
                .filter((a) => {
                    const k = `${norm(clean(a.artist?.name))}::${norm(a.title || "")}`;
                    if (seen.has(k)) return false;
                    seen.add(k);
                    return true;
                })
                .slice(0, limit);
        },
    );
}

export type SimilarSeed = {
    id?: string;
    sourceUrl?: string;
    title?: string;
    artist?: string;
};

export function youtubeId(
    id?: string,
    sourceUrl?: string | null,
): string | null {
    const fromUrl = sourceUrl?.match(
        /(?:youtu\.be\/|youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/))([\w-]{11})/,
    )?.[1];
    if (fromUrl) return fromUrl;
    if (sourceUrl) return null; // another site, so the id is not a YouTube one
    return id?.match(/^lavalink:([\w-]{11})$/)?.[1] ?? null;
}

/** Songs like the given one, best match first, taken from YouTube's mix for it. */
export async function getSimilarTracks(
    seed: SimilarSeed,
    limit = 25,
): Promise<NormalizedTrack[]> {
    let videoId = youtubeId(seed.id, seed.sourceUrl);
    if (!videoId) {
        // Spotify imports, local files and so on: find the song on YouTube first.
        const query = `${seed.artist ?? ""} ${seed.title ?? ""}`.trim();
        if (!query) return [];
        const found = await withTimeout(
            searchTracks(query, 5, 0, ["lavalink"]).catch(
                () => [] as NormalizedTrack[],
            ),
            8000,
            [] as NormalizedTrack[],
        );
        for (const t of found) {
            videoId = youtubeId(t.id, t.sourceUrl);
            if (videoId) break;
        }
        if (!videoId) return [];
    }

    const items = await cached(
        `similar:v2:${videoId}`,
        { ttl: 6 * HOUR, stale: 24 * HOUR, keep: hasItems },
        async () => {
            const mix = await withTimeout(
                lavalink
                    .loadTracks(
                        `https://www.youtube.com/watch?v=${videoId}&list=RD${videoId}`,
                    )
                    .catch(() => null),
                10000,
                null,
            );
            const raw: any[] =
                mix?.loadType === "playlist" && Array.isArray(mix.data?.tracks)
                    ? mix.data.tracks
                    : [];
            return dedupeTracks(raw.map(mapLavalinkTrack)).filter(
                (t) => t.id !== `lavalink:${videoId}`,
            );
        },
    );
    return items.slice(0, limit);
}
