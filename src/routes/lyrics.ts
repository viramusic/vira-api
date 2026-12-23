import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { sendRouteError } from "../http/errors.js";
import { getLyrics } from "../services/lyricsService.js";

const lyricsSchema = z.object({
    title: z.string().trim().min(1).max(300),
    artist: z.string().trim().min(1).max(300),
    album: z.string().trim().max(300).optional(),
    duration: z.coerce.number().min(0).max(36000).optional(),
    isrc: z.string().trim().max(20).optional(),
});

export function registerLyricsRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    app.get(
        "/api/v1/lyrics",
        { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const parsed = lyricsSchema.safeParse(req.query);
            if (!parsed.success)
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: parsed.error.message,
                    },
                });
            try {
                const { title, artist, album, duration, isrc } = parsed.data;
                return {
                    lyrics: await getLyrics({
                        title,
                        artist,
                        album,
                        duration,
                        isrc,
                    }),
                };
            } catch (err) {
                return sendRouteError(req, reply, err, {
                    status: 502,
                    code: "LYRICS_FAILED",
                    message: "Couldn't load lyrics. Try again.",
                });
            }
        },
    );
}
