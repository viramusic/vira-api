import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { sendError, sendRouteError } from "../http/errors.js";
import { apiPath } from "../http/prefixes.js";
import { VIDEO_ID, onlyOnce, servedLocally } from "../http/requestUtils.js";
import { resolvePlayback } from "../services/resolveService.js";
import { findMusicVideo, getVideoStreams, openMedia } from "../services/videoService.js";

const videoSchema = z.object({
    id: z.string().max(300).optional(),
    sourceUrl: z.string().max(2000).optional(),
    title: z.string().min(1).max(300),
    artist: z.string().min(1).max(300),
    duration: z.coerce.number().min(0).optional(),
});

async function sendMedia(
    req: FastifyRequest,
    reply: FastifyReply,
    link: (videoId: string, fresh: boolean) => Promise<string | null | undefined>,
) {
    const { videoId } = req.params as { videoId: string };
    if (!VIDEO_ID.test(videoId))
        return reply.code(400).send({
            error: { code: "BAD_REQUEST", message: "Invalid video id" },
        });
    const gone = new AbortController();
    reply.raw.once("close", () => gone.abort());
    let media: Awaited<ReturnType<typeof openMedia>>;
    try {
        media = await openMedia(
            (fresh) => link(videoId, fresh),
            req.headers.range,
            gone.signal,
        );
    } catch (err) {
        return sendRouteError(req, reply, err, {
            status: 502,
            code: "MEDIA_UNAVAILABLE",
            message: "This can't be played right now. Try again.",
        });
    }
    if (!media)
        return reply.code(404).send({
            error: {
                code: "NOT_PLAYABLE",
                message: "This can't be played",
            },
        });
    const { size, type, start, end, partial, body } = media;
    if (!body)
        return reply.code(416).header("Content-Range", `bytes */${size}`).send();
    if (partial)
        reply
            .code(206)
            .header("Content-Range", `bytes ${start}-${end}/${size}`);
    return reply
        .header("Accept-Ranges", "bytes")
        .header("Content-Length", end - start + 1)
        .header("Cross-Origin-Resource-Policy", "cross-origin")
        .type(type)
        .send(Readable.from(body, { objectMode: false, highWaterMark: 1 }));
}

export function registerMediaRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    app.get("/video", async (req, reply) => {
        const parsed = videoSchema.safeParse(req.query);
        if (!parsed.success)
            return reply.code(400).send({
                error: {
                    code: "BAD_REQUEST",
                    message: parsed.error.message,
                },
            });
        try {
            return { video: await findMusicVideo(parsed.data) };
        } catch (err) {
            return sendRouteError(req, reply, err, {
                status: 502,
                code: "VIDEO_LOOKUP_FAILED",
                message: "Couldn't look up that video. Try again.",
            });
        }
    });

    app.get("/video/:videoId/stream", async (req, reply) => {
        const { videoId } = req.params as { videoId: string };
        if (!VIDEO_ID.test(videoId))
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: "Invalid video id" },
            });
        try {
            const streams = await getVideoStreams(
                videoId,
                (req.query as { fresh?: string } | undefined)?.fresh === "1",
            );
            if (!streams)
                return reply.code(404).send({
                    error: {
                        code: "NOT_PLAYABLE",
                        message: "This video can't be played",
                    },
                });
            return {
                audioUrl: servedLocally(req)
                    ? streams.audioUrl
                    : apiPath(`/video/${videoId}/sound${onlyOnce(req)}`),
            };
        } catch (err) {
            return sendRouteError(req, reply, err, {
                status: 502,
                code: "VIDEO_UNAVAILABLE",
                message: "Couldn't load that video. Try again.",
            });
        }
    });

    const songLink = async (id: string, fresh: boolean) =>
        (await resolvePlayback({ sourceUrl: `https://www.youtube.com/watch?v=${id}` }, fresh)).url;

    app.get("/video/:videoId/picture", async (req, reply) => {
        try {
            return await sendMedia(
                req,
                reply,
                async (id, fresh) => (await getVideoStreams(id, fresh))?.videoUrl,
            );
        } catch (err) {
            return sendError(req, reply, err);
        }
    });
    app.get("/video/:videoId/sound", async (req, reply) => {
        try {
            return await sendMedia(
                req,
                reply,
                async (id, fresh) => (await getVideoStreams(id, fresh))?.audioUrl,
            );
        } catch (err) {
            return sendError(req, reply, err);
        }
    });
    app.get("/audio/:videoId", async (req, reply) => {
        try {
            return await sendMedia(req, reply, songLink);
        } catch (err) {
            return sendError(req, reply, err);
        }
    });
}
