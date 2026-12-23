import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { logger } from "../config/logger.js";
import { sendRouteError } from "../http/errors.js";
import { lavalink } from "../lavalink/client.js";
import { resolvePlayback } from "../services/resolveService.js";

const playerBody = z.object({
    guildId: z.string().min(1).max(100),
    voiceChannelId: z.string().max(100).optional(),
    track: z.string().max(10_000).optional(), // encoded lavalink track or query or trackId
    query: z.string().max(500).optional(),
    trackId: z.string().max(200).optional(),
    position: z.number().int().min(0).max(86_400_000).optional(),
    volume: z.number().int().min(0).max(1000).optional(),
    pause: z.boolean().optional(),
});

const RATE = (max: number) => ({
    config: { rateLimit: { max, timeWindow: "1 minute" } },
});

function playerFailure(
    req: FastifyRequest,
    reply: FastifyReply,
    err: unknown,
    message: string,
) {
    const unavailable = !lavalink.isReady;
    return sendRouteError(req, reply, err, {
        status: unavailable ? 503 : 502,
        code: unavailable ? "LAVALINK_UNAVAILABLE" : "LAVALINK_PLAYER_ERROR",
        message,
    });
}

export function registerPlayerRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    app.post("/api/v1/player/play", RATE(30), async (req, reply) => {
        const body = playerBody.safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: body.error.message },
            });
        const { guildId, voiceChannelId, track, query, trackId } = body.data;
        logger.info(
            {
                stage: "player.play.request",
                guildId,
                hasTrack: Boolean(track),
                hasQuery: Boolean(query),
                hasTrackId: Boolean(trackId),
                hasVoiceChannel: Boolean(voiceChannelId),
            },
            "Player play requested",
        );
        if (!lavalink.isReady) {
            return reply.code(503).send({
                error: {
                    code: "LAVALINK_NOT_READY",
                    message: "Lavalink session not ready",
                },
            });
        }

        let encoded = track;
        let resolved: any = null;
        try {
            if (!encoded) {
                resolved = await resolvePlayback({ trackId, query });
                encoded = resolved?.lavalink?.track || undefined;
                // If resolved to direct URL (Jamendo), ask Lavalink to play the URL directly.
                if (!encoded && resolved?.url) encoded = resolved.url;
            }
        } catch (err) {
            return playerFailure(
                req,
                reply,
                err,
                "Couldn't resolve that track. Try again.",
            );
        }
        if (!encoded) {
            logger.warn(
                {
                    stage: "player.play.not_playable",
                    guildId,
                    reason: resolved?.reason || null,
                },
                "Player play: no playable source resolved",
            );
            return reply.code(404).send({
                error: {
                    code: "NOT_PLAYABLE",
                    message: "No playable source resolved",
                },
                resolved,
            });
        }

        const update: any = { track: { encoded } };
        // NOTE: Lavalink voice playback requires a prior voice state update (voice endpoint/sessionId/token) from Discord gateway.
        // This desktop app does not provide Discord voice state; this endpoint is for bot/voice integrations.
        if (voiceChannelId) update.voice = { channelId: voiceChannelId };
        if (typeof body.data.volume === "number")
            update.volume = body.data.volume;
        try {
            const player = await lavalink.updatePlayer(guildId, update);
            logger.info(
                {
                    stage: "player.play.ok",
                    guildId,
                    playing: player?.playing ?? null,
                    track: player?.track?.info?.title ?? null,
                },
                "Player play dispatched to Lavalink",
            );
            return { ok: true, player, resolved };
        } catch (err) {
            return sendRouteError(req, reply, err, {
                status: lavalink.isReady ? 502 : 503,
                code: lavalink.isReady
                    ? "LAVALINK_PLAYER_ERROR"
                    : "LAVALINK_UNAVAILABLE",
                message: "Couldn't start playback. Try again.",
            });
        }
    });

    app.post("/api/v1/player/pause", RATE(60), async (req, reply) => {
        const body = playerBody.safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: body.error.message },
            });
        try {
            const player = await lavalink.updatePlayer(body.data.guildId, {
                paused: true,
            });
            return { ok: true, player };
        } catch (err) {
            return playerFailure(
                req,
                reply,
                err,
                "Couldn't pause playback. Try again.",
            );
        }
    });

    app.post("/api/v1/player/resume", RATE(60), async (req, reply) => {
        const body = playerBody.safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: body.error.message },
            });
        try {
            const player = await lavalink.updatePlayer(body.data.guildId, {
                paused: false,
            });
            return { ok: true, player };
        } catch (err) {
            return playerFailure(
                req,
                reply,
                err,
                "Couldn't resume playback. Try again.",
            );
        }
    });

    app.post("/api/v1/player/stop", RATE(60), async (req, reply) => {
        const body = playerBody.safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: body.error.message },
            });
        try {
            const player = await lavalink.updatePlayer(body.data.guildId, {
                track: { encoded: null },
            });
            return { ok: true, player };
        } catch (err) {
            return playerFailure(
                req,
                reply,
                err,
                "Couldn't stop playback. Try again.",
            );
        }
    });

    app.post("/api/v1/player/seek", RATE(60), async (req, reply) => {
        const body = playerBody.safeParse(req.body);
        if (!body.success || typeof body.data.position !== "number")
            return reply.code(400).send({
                error: {
                    code: "BAD_REQUEST",
                    message: "guildId and position are required",
                },
            });
        try {
            const player = await lavalink.updatePlayer(body.data.guildId, {
                position: body.data.position,
            });
            return { ok: true, player };
        } catch (err) {
            return playerFailure(
                req,
                reply,
                err,
                "Couldn't seek playback. Try again.",
            );
        }
    });

    app.post("/api/v1/player/volume", RATE(60), async (req, reply) => {
        const body = playerBody.safeParse(req.body);
        if (!body.success || typeof body.data.volume !== "number")
            return reply.code(400).send({
                error: {
                    code: "BAD_REQUEST",
                    message: "guildId and volume are required",
                },
            });
        try {
            const player = await lavalink.updatePlayer(body.data.guildId, {
                volume: body.data.volume,
            });
            return { ok: true, player };
        } catch (err) {
            return playerFailure(
                req,
                reply,
                err,
                "Couldn't change the volume. Try again.",
            );
        }
    });

    app.get("/api/v1/player/:guildId", RATE(120), async (req, reply) => {
        const { guildId } = req.params as { guildId: string };
        if (!/^[\w-]{1,100}$/.test(guildId))
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: "Invalid guild id" },
            });
        try {
            const player = await lavalink.getPlayer(guildId);
            return { item: player };
        } catch (err) {
            return sendRouteError(req, reply, err, {
                status: 503,
                code: "LAVALINK_UNAVAILABLE",
                message: "Lavalink is unavailable right now.",
            });
        }
    });
}
