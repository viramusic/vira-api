import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { startAppleImportStream } from "../appleImportStream.js";
import { cached } from "../cache/cache.js";
import { prisma } from "../db/prisma.js";
import { safeClientMessage, sendRouteError } from "../http/errors.js";
import { lavalink } from "../lavalink/client.js";
import { requireUser, type AuthedRequest } from "../middleware/auth.js";
import {
    normalizeMatchText,
    trackMatchKey,
} from "../providers/appleMusicImport.js";
import {
    importPlaylistFromUrl,
    parseImportUrl,
    SOURCE_LABEL,
    type ImportSource,
} from "../providers/playlistImport.js";
import { previewSpotifyPlaylist } from "../providers/spotifyImport.js";
import { searchTracks } from "../services/searchService.js";
import { cleanArtistName } from "../services/artistName.js";
import {
    savePlaylistWithTracksBySource,
    tagDescription,
    type PlaylistTrackRow,
} from "../services/playlistService.js";

function importFailure(err: unknown) {
    const client = safeClientMessage(err);
    if (client) {
        if (/not found|private|unavailable/i.test(client))
            return {
                status: 404,
                code: "NOT_FOUND",
                message: client,
            } as const;
        if (
            /invalid|only .*apple|playlist (url|link)|paste|doesn't look|not allowed/i.test(
                client,
            )
        )
            return {
                status: 400,
                code: "INVALID_URL",
                message: client,
            } as const;
    }
    return {
        status: 502,
        code: "IMPORT_FAILED",
        message: "Failed to import that playlist. Try again.",
    } as const;
}

function parseUrlMessage(err: unknown, fallback: string) {
    return safeClientMessage(err) || fallback;
}

export function registerImportRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    // Generic playlist import by URL (Spotify supported, YouTube/SoundCloud via Lavalink)
    app.post("/import/playlist-url",
        { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
        async (req, reply) => {
        const body = z
            .object({ url: z.string().min(1).max(2000) })
            .safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: "url is required" },
            });
        const input = body.data.url.trim();
        const isSpotify =
            /open\.spotify\.com\/(playlist|track)\//i.test(input) ||
            /^spotify:(playlist|track):/i.test(input);
        const isYouTube =
            /youtube\.com\/(playlist\?|watch\?)/i.test(input) ||
            /youtu\.be\//i.test(input) ||
            /music\.youtube\.com\//i.test(input);
        const isSoundCloud = /soundcloud\.com\//i.test(input);

        if (isSpotify) {
            try {
                const preview = await previewSpotifyPlaylist(input, (url) =>
                    lavalink.loadTracks(url),
                );
                return { ...preview, source: "spotify" };
            } catch (err) {
                return sendRouteError(req, reply, err, {
                    status: 502,
                    code: "IMPORT_FAILED",
                    message: "Couldn't load that Spotify playlist. Try again.",
                });
            }
        }

        if (isYouTube || isSoundCloud) {
            try {
                const loaded = await lavalink.loadTracks(input);
                if (
                    !loaded ||
                    loaded.loadType === "empty" ||
                    loaded.loadType === "error"
                ) {
                    return reply.code(404).send({
                        error: {
                            code: "NOT_FOUND",
                            message: "No tracks found for that URL",
                        },
                    });
                }
                if (
                    loaded.loadType === "playlist" &&
                    Array.isArray(loaded.data?.tracks)
                ) {
                    const plInfo = loaded.data.info || {};
                    const items = loaded.data.tracks.map(
                        (t: any, i: number) => {
                            const info = t?.info || {};
                            return {
                                id: `import:${plInfo?.name || "playlist"}:${i}:${info.identifier || info.title || i}`,
                                provider:
                                    info.sourceName ||
                                    (isYouTube ? "youtube" : "soundcloud"),
                                title: info.title || "Unknown Title",
                                artist: cleanArtistName(
                                    info.author || "Unknown Artist",
                                    info.title,
                                ),
                                album:
                                    info.albumName ||
                                    plInfo?.name ||
                                    "Imported Playlist",
                                duration: info.length
                                    ? Math.round(info.length / 1000)
                                    : 0,
                                artwork: info.artworkUrl || null,
                                sourceUrl: info.uri || input,
                                isrc: info.isrc || null,
                            };
                        },
                    );
                    return {
                        playlist: {
                            id: input,
                            name: plInfo?.name || "Imported Playlist",
                            description: "Imported from URL",
                            artwork: items[0]?.artwork || null,
                            owner: null,
                            trackCount: items.length,
                        },
                        items,
                        source: isYouTube ? "youtube" : "soundcloud",
                    };
                }
                // Single track
                const t =
                    loaded.loadType === "track"
                        ? loaded.data
                        : Array.isArray(loaded.data)
                          ? loaded.data[0]
                          : null;
                const info = t?.info;
                if (!info)
                    return reply.code(404).send({
                        error: {
                            code: "NOT_FOUND",
                            message: "No tracks found",
                        },
                    });
                const item = {
                    id: `import:track:${info.identifier || info.title}`,
                    provider:
                        info.sourceName ||
                        (isYouTube ? "youtube" : "soundcloud"),
                    title: info.title || "Unknown",
                    artist: cleanArtistName(
                        info.author || "Unknown Artist",
                        info.title,
                    ),
                    album: info.albumName || "Imported",
                    duration: info.length
                        ? Math.round(info.length / 1000)
                        : 0,
                    artwork: info.artworkUrl || null,
                    sourceUrl: info.uri || input,
                    isrc: info.isrc || null,
                };
                return {
                    playlist: {
                        id: input,
                        name: info.title || "Imported Track",
                        description: "Imported from URL",
                        artwork: info.artworkUrl || null,
                        owner: null,
                        trackCount: 1,
                    },
                    items: [item],
                    source: isYouTube ? "youtube" : "soundcloud",
                };
            } catch (err) {
                return sendRouteError(req, reply, err, {
                    status: 502,
                    code: "IMPORT_FAILED",
                    message: "Couldn't load that playlist. Try again.",
                });
            }
        }

        return reply.code(400).send({
            error: {
                code: "UNSUPPORTED_URL",
                message:
                    "This URL is not supported for direct import yet. Use a Spotify, YouTube, or SoundCloud playlist/track URL, or import a CSV file.",
            },
        });
    },
    );

    // Spotify playlist import (returns metadata; playback resolved on demand)
    app.get("/import/spotify/playlist",
        { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
        async (req, reply) => {
        const schema = z.object({ url: z.string().min(1).max(2000) });
        const parsed = schema.safeParse(req.query);
        if (!parsed.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: "url is required" },
            });
        try {
            return await previewSpotifyPlaylist(
                parsed.data.url.trim(),
                (url) => lavalink.loadTracks(url),
            );
        } catch (err) {
            return sendRouteError(req, reply, err, {
                status: 502,
                code: "SPOTIFY_IMPORT_FAILED",
                message: "Couldn't load that Spotify playlist. Try again.",
            });
        }
    },
    );
}

function loadImportedPlaylist(
    parsedUrl: { source: ImportSource; url: string; playlistId: string },
    refresh = false,
) {
    return cached(
        `import:preview:${parsedUrl.source}:${parsedUrl.playlistId}`,
        { ttl: 600, stale: 300, refresh },
        () =>
            importPlaylistFromUrl(parsedUrl.url, (u) =>
                lavalink.loadTracks(u),
            ),
    );
}

// --- Apple Music playlist import ---
/** Older app builds still call /api/import/apple-music... Mounted under LEGACY_API_PREFIX. */
export function registerLegacyImportRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    app.post(
        "/import/apple-music",
        {
            config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
        },
        async (req, reply) => {
            const body = z
                .object({ url: z.string().min(1).max(2000) })
                .safeParse(req.body);
            if (!body.success)
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: "A public playlist link is required.",
                    },
                });

            let parsedUrl: {
                source: ImportSource;
                url: string;
                playlistId: string;
            };
            try {
                parsedUrl = parseImportUrl(body.data.url);
            } catch (err) {
                return reply.code(400).send({
                    error: {
                        code: "INVALID_URL",
                        message: parseUrlMessage(
                            err,
                            "Invalid Apple Music playlist URL.",
                        ),
                    },
                });
            }

            try {
                return await loadImportedPlaylist(parsedUrl);
            } catch (err) {
                const failure = importFailure(err);
                if (failure.status >= 500)
                    return sendRouteError(req, reply, err, failure);
                return reply
                    .code(failure.status)
                    .send({
                        error: { code: failure.code, message: failure.message },
                    });
            }
        },
    );

    // Creates the playlist on Vira, matching songs against the existing music DB. Streams NDJSON progress events.
    app.post(
        "/import/apple-music/create",
        {
            config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
        },
        async (req, reply) => {
            const r = req as AuthedRequest;
            await requireUser(r, reply);
            if (reply.sent) return;
            const body = z
                .object({
                    url: z.string().min(1).max(2000),
                    name: z.string().min(1).max(120).optional(),
                })
                .safeParse(req.body);
            if (!body.success)
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: "A public playlist link is required.",
                    },
                });

            let parsedUrl: {
                source: ImportSource;
                url: string;
                playlistId: string;
            };
            try {
                parsedUrl = parseImportUrl(body.data.url);
            } catch (err) {
                return reply.code(400).send({
                    error: {
                        code: "INVALID_URL",
                        message: parseUrlMessage(
                            err,
                            "Invalid Apple Music playlist URL.",
                        ),
                    },
                });
            }

            let playlist: Awaited<ReturnType<typeof loadImportedPlaylist>>;
            try {
                playlist = await loadImportedPlaylist(parsedUrl);
            } catch (err) {
                const failure = importFailure(err);
                if (failure.status >= 500)
                    return sendRouteError(req, reply, err, failure);
                return reply
                    .code(failure.status)
                    .send({
                        error: { code: failure.code, message: failure.message },
                    });
            }

            const chosenName =
                String(
                    body.data.name ||
                        playlist.title ||
                        `Imported ${SOURCE_LABEL[parsedUrl.source]} Playlist`,
                )
                    .trim()
                    .slice(0, 120) || playlist.title;
            const tracks = Array.isArray(playlist.tracks)
                ? playlist.tracks
                : [];

            startAppleImportStream(reply);

            let closed = false;
            reply.raw.on("close", () => {
                closed = true;
            });
            const send = (event: any) => {
                if (closed) return;
                try {
                    reply.raw.write(JSON.stringify(event) + "\n");
                } catch {
                    closed = true;
                }
            };

            send({ type: "start", total: tracks.length, title: chosenName });

            const matched: any[] = [];
            const unmatched: any[] = [];
            const seenMatchKeys = new Set<string>();

            // Concurrency-limited matcher against existing music DB.
            const concurrency = 6;
            let cursor = 0;
            let completed = 0;

            const normalize = (s: string) => normalizeMatchText(s);
            const matchTrack = async (t: any) => {
                const titleNorm = normalize(t.title);
                const artistNorm = normalize(t.artist);
                if (!titleNorm) return null;

                // 1) Exact case-insensitive title+artist match in DB.
                const exact = await prisma.track
                    .findFirst({
                        where: {
                            title: { equals: t.title, mode: "insensitive" },
                            artistName: {
                                equals: t.artist,
                                mode: "insensitive",
                            },
                        },
                        select: {
                            id: true,
                            provider: true,
                            providerId: true,
                            title: true,
                            artistName: true,
                            albumTitle: true,
                            artwork: true,
                            duration: true,
                            sourceUrl: true,
                            isrc: true,
                        },
                    })
                    .catch(() => null);
                if (exact) return exact;

                // 2) Normalized containment: find candidates by title contains first meaningful token, then compare normalized.
                const titleToken = titleNorm
                    .split(" ")
                    .filter((w: string) => w.length >= 3)
                    .slice(0, 3)
                    .join(" ");
                if (titleToken) {
                    const candidates = await prisma.track
                        .findMany({
                            where: {
                                title: {
                                    contains: titleToken,
                                    mode: "insensitive",
                                },
                                ...(artistNorm
                                    ? {
                                          artistName: {
                                              contains:
                                                  artistNorm.split(" ")[0] ||
                                                  artistNorm,
                                              mode: "insensitive",
                                          },
                                      }
                                    : {}),
                            },
                            take: 15,
                            select: {
                                id: true,
                                provider: true,
                                providerId: true,
                                title: true,
                                artistName: true,
                                albumTitle: true,
                                artwork: true,
                                duration: true,
                                sourceUrl: true,
                                isrc: true,
                            },
                        })
                        .catch(() => [] as any[]);

                    let best: any = null;
                    let bestScore = 0;
                    for (const c of candidates) {
                        const cTitle = normalize(c.title);
                        const cArtist = normalize(c.artistName || "");
                        let score = 0;
                        if (cTitle === titleNorm) score += 3;
                        else if (
                            cTitle &&
                            (cTitle.includes(titleNorm) ||
                                titleNorm.includes(cTitle))
                        )
                            score += 2;
                        if (artistNorm && cArtist === artistNorm) score += 3;
                        else if (
                            artistNorm &&
                            cArtist &&
                            (cArtist.includes(artistNorm) ||
                                artistNorm.includes(cArtist))
                        )
                            score += 1;
                        if (score > bestScore) {
                            bestScore = score;
                            best = c;
                        }
                    }
                    // Require a strong enough match (title+artist both reasonably close).
                    if (best && bestScore >= 4) return best;
                }

                // 3) Last resort: quick search in existing providers (best-effort, limited).
                try {
                    const q = `${t.artist} ${t.title}`.trim().slice(0, 120);
                    if (q) {
                        const results = await searchTracks(q, 5, 0);
                        const wantKey = trackMatchKey(t.title, t.artist);
                        const found =
                            results.find(
                                (r: any) =>
                                    trackMatchKey(
                                        r.title || "",
                                        r.artist?.name || "",
                                    ) === wantKey,
                            ) ||
                            results.find((r: any) => {
                                const rt = normalize(r.title || "");
                                const ra = normalize(r.artist?.name || "");
                                return (
                                    rt === titleNorm &&
                                    (!artistNorm ||
                                        ra === artistNorm ||
                                        ra.includes(artistNorm) ||
                                        artistNorm.includes(ra))
                                );
                            });
                        if (found)
                            return {
                                id: found.id,
                                provider: found.provider,
                                providerId: found.id?.includes(":")
                                    ? found.id.split(":").slice(1).join(":")
                                    : found.id,
                                title: found.title,
                                artistName: found.artist?.name || t.artist,
                                albumTitle:
                                    found.album?.title || t.album || null,
                                artwork: found.artwork || t.artwork || null,
                                duration:
                                    found.duration ||
                                    Math.round((t.durationMs || 0) / 1000),
                                sourceUrl: found.sourceUrl || null,
                                isrc: found.isrc || null,
                            };
                    }
                } catch {
                    // ignore search failures
                }
                return null;
            };

            const worker = async () => {
                while (true) {
                    if (closed) return;
                    const i = cursor++;
                    if (i >= tracks.length) return;
                    const t = tracks[i];
                    try {
                        const match = await matchTrack(t);
                        if (match) {
                            matched.push({ sourceIndex: i, track: t, match });
                        } else {
                            unmatched.push({ sourceIndex: i, track: t });
                        }
                    } catch {
                        unmatched.push({
                            sourceIndex: i,
                            track: t,
                            error: "Match failed",
                        });
                    }
                    completed++;
                    send({
                        type: "progress",
                        completed,
                        total: tracks.length,
                        matched: matched.length,
                        unmatched: unmatched.length,
                        current: {
                            title: t.title,
                            artist: t.artist,
                            index: t.index,
                        },
                    });
                }
            };

            const workers = Array.from(
                { length: Math.min(concurrency, Math.max(1, tracks.length)) },
                () => worker(),
            );
            await Promise.all(workers);
            if (closed) return;

            // Preserve original order in the created playlist.
            const byIndex = new Map<number, any>();
            for (const m of matched) byIndex.set(m.sourceIndex, m);

            const playlistRows: PlaylistTrackRow[] = tracks.map(
                (t: any, i: number) => {
                    const m = byIndex.get(i);
                    if (m?.match) {
                        const db = m.match;
                        return {
                            trackId:
                                typeof db.id === "string" &&
                                !db.id.includes(":")
                                    ? db.id
                                    : undefined,
                            title: t.title,
                            artistName: t.artist,
                            albumTitle: t.album || db.albumTitle || null,
                            artwork: t.artwork || db.artwork || null,
                            duration:
                                Math.round((t.durationMs || 0) / 1000) ||
                                Math.round(db.duration || 0),
                            provider: db.provider || null,
                            providerId:
                                db.providerId ||
                                (typeof db.id === "string" ? db.id : null),
                            sourceUrl: db.sourceUrl || t.url || null,
                            metadata: {
                                sourceId: t.songId,
                                sourceUrl: t.url,
                                explicit: t.explicit,
                                originalPosition: t.index,
                                matched: true,
                                importedFrom: parsedUrl.source,
                            },
                        };
                    }
                    return {
                        title: t.title,
                        artistName: t.artist,
                        albumTitle: t.album || null,
                        artwork: t.artwork || null,
                        duration: Math.round((t.durationMs || 0) / 1000),
                        provider: parsedUrl.source,
                        providerId: t.songId
                            ? `${parsedUrl.source}:${t.songId}`
                            : null,
                        sourceUrl: t.url || null,
                        metadata: {
                            sourceId: t.songId,
                            sourceUrl: t.url,
                            explicit: t.explicit,
                            originalPosition: t.index,
                            matched: false,
                            importedFrom: parsedUrl.source,
                        },
                    };
                },
            );

            const description = [
                `Imported from ${SOURCE_LABEL[parsedUrl.source]}${playlist.creator ? ` - ${playlist.creator}` : ""}`,
                playlist.url ? `Source: ${playlist.url}` : null,
            ]
                .filter(Boolean)
                .join("\n");

            // Upsert by source playlist id for this user, serialized per user so
            // concurrent imports of the same playlist cannot create duplicates.
            let saved: Awaited<
                ReturnType<typeof savePlaylistWithTracksBySource>
            >;
            try {
                saved = await savePlaylistWithTracksBySource({
                    userId: r.user!.id,
                    name: chosenName,
                    description: tagDescription(
                        description,
                        parsedUrl.source,
                        parsedUrl.playlistId,
                    ),
                    artwork: playlist.artwork || null,
                    isPublic: undefined,
                    tracks: playlistRows,
                    source: parsedUrl.source,
                    sourcePlaylistId: parsedUrl.playlistId,
                });
            } catch (err) {
                req.log.error({ err }, "Apple Music import save failed");
                send({
                    type: "error",
                    message: "The playlist couldn't be saved. Try again.",
                });
                if (!closed) reply.raw.end();
                return;
            }
            const created = saved.playlist;

            const result = {
                type: "done",
                playlist: {
                    id: created.id,
                    name: created.name,
                    description: created.description,
                    artwork: created.artwork,
                    trackCount: created._count?.items ?? created.items.length,
                    source: parsedUrl.source,
                    sourcePlaylistId: parsedUrl.playlistId,
                },
                imported: tracks.length,
                matched: matched.length,
                unmatched: unmatched.length,
                unmatchedTracks: unmatched.map((u: any) => ({
                    index: u.track.index,
                    title: u.track.title,
                    artist: u.track.artist,
                })),
                warnings: playlist.warnings || [],
            };
            send(result);
            if (!closed) reply.raw.end();
        },
    );
}
