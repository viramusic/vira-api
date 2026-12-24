import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { env } from "../config/env.js";
import {
    searchAlbums,
    searchArtists,
    searchTracks,
} from "../services/searchService.js";

export const qSchema = z.object({
    q: z.string().trim().min(1).max(200),
    limit: z.coerce.number().int().min(1).max(50).optional().default(20),
    offset: z.coerce.number().int().min(0).optional().default(0),
    provider: z.string().max(200).optional(),
    providers: z.string().max(200).optional(),
});

export const parseProviders = (q: { provider?: string; providers?: string }) => {
    // Apps before 0.3.1 ask for lavalink, because their player can only play YouTube songs.
    // Newer ones ask for nothing and get SEARCH_PROVIDERS.
    const raw = q.providers || q.provider;
    if (raw)
        return raw
            .split(",")
            .map((s) => s.trim().toLowerCase())
            .filter(Boolean)
            .slice(0, 20);
    return env.searchProviders && env.searchProviders.length > 0
        ? env.searchProviders
        : null;
};

const badQuery = (message: string) => ({
    error: { code: "BAD_REQUEST", message },
});

export function registerSearchRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    app.get("/search", async (req, reply) => {
        const parsed = qSchema.safeParse(req.query);
        if (!parsed.success)
            return reply.code(400).send(badQuery(parsed.error.message));
        const { q, limit, offset } = parsed.data;
        const providerIds = parseProviders(parsed.data);
        const [tracks, artists, albums] = await Promise.all([
            searchTracks(q, limit, offset, providerIds),
            providerIds &&
            !providerIds.includes("musicbrainz") &&
            !providerIds.includes("jamendo")
                ? Promise.resolve([])
                : searchArtists(q, Math.min(limit, 10), 0),
            providerIds &&
            !providerIds.includes("musicbrainz") &&
            !providerIds.includes("jamendo")
                ? Promise.resolve([])
                : searchAlbums(q, Math.min(limit, 10), 0),
        ]);
        return {
            query: q,
            tracks: { items: tracks, limit, offset },
            artists: { items: artists },
            albums: { items: albums },
        };
    });

    app.get("/search/tracks", async (req, reply) => {
        const parsed = qSchema.safeParse(req.query);
        if (!parsed.success)
            return reply.code(400).send(badQuery(parsed.error.message));
        const providerIds = parseProviders(parsed.data);
        const items = await searchTracks(
            parsed.data.q,
            parsed.data.limit,
            parsed.data.offset,
            providerIds,
        );
        return {
            items,
            query: parsed.data.q,
            limit: parsed.data.limit,
            offset: parsed.data.offset,
            provider: providerIds?.join(",") || "all",
        };
    });

    app.get("/search/artists", async (req, reply) => {
        const parsed = qSchema.safeParse(req.query);
        if (!parsed.success)
            return reply.code(400).send(badQuery(parsed.error.message));
        const items = await searchArtists(
            parsed.data.q,
            parsed.data.limit,
            parsed.data.offset,
        );
        return {
            items,
            query: parsed.data.q,
            limit: parsed.data.limit,
            offset: parsed.data.offset,
        };
    });

    app.get("/search/albums", async (req, reply) => {
        const parsed = qSchema.safeParse(req.query);
        if (!parsed.success)
            return reply.code(400).send(badQuery(parsed.error.message));
        const items = await searchAlbums(
            parsed.data.q,
            parsed.data.limit,
            parsed.data.offset,
        );
        return {
            items,
            query: parsed.data.q,
            limit: parsed.data.limit,
            offset: parsed.data.offset,
        };
    });
}

/** Older app builds still call /api/search/tracks and /api/tracks/trending. Mounted under LEGACY_API_PREFIX. */
export function registerLegacySearchRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    app.get("/search/tracks", async (req, reply) => {
        const parsed = qSchema.safeParse(req.query);
        if (!parsed.success)
            return reply.code(400).send(badQuery(parsed.error.message));
        const providerIds = parseProviders(parsed.data);
        const items = await searchTracks(
            parsed.data.q,
            parsed.data.limit,
            parsed.data.offset,
            providerIds,
        );
        return {
            items,
            query: parsed.data.q,
            limit: parsed.data.limit,
            offset: parsed.data.offset,
            provider: providerIds?.join(",") || "unified",
        };
    });

    app.get("/tracks/trending", async (req, reply) => {
        const query = z
            .object({
                limit: z.coerce.number().int().min(1).max(50).default(20),
                provider: z.string().max(200).optional(),
                providers: z.string().max(200).optional(),
            })
            .safeParse(req.query);
        if (!query.success)
            return reply.code(400).send(badQuery(query.error.message));
        const limit = query.data.limit;
        const providerIds = parseProviders(query.data) ??
            env.searchProviders ?? ["lavalink"];
        const items = await searchTracks(
            "trending music",
            limit,
            0,
            providerIds,
        );
        return { items, provider: providerIds.join(",") };
    });
}
