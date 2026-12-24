import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sendRouteError } from "../http/errors.js";
import { apiPath } from "../http/prefixes.js";
import { VIDEO_ID, onlyOnce, servedLocally } from "../http/requestUtils.js";
import { extractVideoId } from "../providers/youtubeStream.js";
import { getSimilarTracks } from "../services/searchService.js";
import { resolvePlayback } from "../services/resolveService.js";

const similarSchema = z.object({
    id: z.string().max(300).optional(),
    sourceUrl: z.string().max(2000).optional(),
    title: z.string().max(300).optional(),
    artist: z.string().max(300).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
});

export function registerResolveRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    app.get("/tracks/:id/playback",
        { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const { id } = req.params as { id: string };
            try {
                const result = await resolvePlayback({ trackId: id });
                if (!result.playable)
                    return reply.code(404).send({
                        error: {
                            code: "NOT_PLAYABLE",
                            message: result.reason || "No playable source",
                        },
                        result,
                    });
                return result;
            } catch (err) {
                return sendRouteError(req, reply, err, {
                    status: 502,
                    code: "PLAYBACK_RESOLVE_FAILED",
                    message: "Couldn't load playback for that track. Try again.",
                });
            }
        },
    );

    // Songs like the one described. Works for any track, including ones the API has no record of.
    app.get("/similar", async (req, reply) => {
        const parsed = similarSchema.safeParse(req.query);
        if (!parsed.success)
            return reply.code(400).send({
                error: {
                    code: "BAD_REQUEST",
                    message: parsed.error.message,
                },
            });
        const { limit, ...seed } = parsed.data;
        try {
            return { items: await getSimilarTracks(seed, limit) };
        } catch (err) {
            return sendRouteError(req, reply, err, {
                status: 502,
                code: "SIMILAR_FAILED",
                message: "Couldn't find similar tracks. Try again.",
            });
        }
    });

    // Playback resolve. Playing music gets its own allowance, so history, device sync and artist photos can't use it up.
    app.get("/resolve/:query",
        { config: { rateLimit: { max: 150, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const { query } = req.params as { query: string };
            if (query.length > 500)
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: "That search is too long.",
                    },
                });
            const q = req.query as Record<string, unknown> | undefined;
            const quality =
                q?.quality === "lossless"
                    ? "lossless"
                    : q?.quality === "high"
                      ? "high"
                      : "auto";
            try {
                const result = await resolvePlayback(
                    {
                        query,
                        sourceUrl:
                            typeof q?.sourceUrl === "string" &&
                            q.sourceUrl.length <= 2000
                                ? q.sourceUrl
                                : undefined,
                        provider:
                            typeof q?.provider === "string" &&
                            q.provider.length <= 50
                                ? q.provider
                                : undefined,
                        trackId:
                            typeof q?.trackId === "string" &&
                            q.trackId.length <= 500
                                ? q.trackId
                                : undefined,
                        quality,
                        cleanOnly: q?.clean === "1",
                        // The desktop apps can. Websites can't, and say where they are.
                        playsVideos:
                            !req.headers.origin ||
                            /^(tauri|https?):\/\/(tauri\.)?localhost(:\d+)?$/.test(
                                req.headers.origin,
                            ),
                    },
                    q?.fresh === "1",
                );
                if (
                    result.url &&
                    /\.googlevideo\.com\//.test(result.url) &&
                    !servedLocally(req)
                ) {
                    const id = [q?.sourceUrl, result.lavalink?.info?.uri]
                        .map((u) =>
                            u ? extractVideoId(String(u)) : null,
                        )
                        .find((v) => v && VIDEO_ID.test(v));
                    if (id)
                        return {
                            ...result,
                            url: apiPath(`/audio/${id}${onlyOnce(req)}`),
                        };
                }
                return result;
            } catch (err) {
                return sendRouteError(req, reply, err, {
                    status: 502,
                    code: "RESOLVE_FAILED",
                    message: "Couldn't resolve that track. Try again.",
                });
            }
        },
    );
}
