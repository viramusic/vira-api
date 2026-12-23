import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../db/prisma.js";
import { requireUser, type AuthedRequest } from "../middleware/auth.js";
import {
    jsonInput,
    metadataSchema,
    optionalArtworkSchema,
} from "../services/validation.js";

const optionalShort = z.string().max(300).optional().nullable();
const optionalLong = z.string().max(2000).optional().nullable();

const favoriteSchema = z.object({
    type: z.enum(["track", "artist", "album"]),
    provider: z.string().max(40).optional().nullable(),
    providerId: z.string().max(200).optional().nullable(),
    title: z.string().min(1).max(300),
    artistName: optionalShort,
    albumTitle: optionalShort,
    artwork: optionalArtworkSchema,
    sourceUrl: optionalLong,
    metadata: metadataSchema,
});

const historySchema = z.object({
    provider: z.string().max(40).optional().nullable(),
    providerId: z.string().max(200).optional().nullable(),
    title: z.string().min(1).max(300),
    artistName: z.string().min(1).max(300),
    albumTitle: optionalShort,
    artwork: optionalArtworkSchema,
    duration: z.number().int().min(0).max(86_400).optional().default(0),
    completionPercent: z.number().min(0).max(100).optional().default(0),
    playDurationSeconds: z
        .number()
        .int()
        .min(0)
        .max(86_400)
        .optional()
        .default(0),
    skipped: z.boolean().optional().default(false),
    sourceUrl: optionalLong,
});

export function registerLibraryRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    app.get("/api/v1/library/favorites", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const parsed = z
            .object({
                type: z.enum(["track", "artist", "album"]).optional(),
            })
            .safeParse(req.query);
        if (!parsed.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: "Invalid favorite type" },
            });
        const items = await prisma.userFavorite.findMany({
            where: {
                userId: r.user!.id,
                ...(parsed.data.type ? { type: parsed.data.type } : {}),
            },
            orderBy: { createdAt: "desc" },
            take: 200,
        });
        return { items };
    });

    app.post(
        "/api/v1/library/favorites",
        { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const r = req as AuthedRequest;
            await requireUser(r, reply);
            if (reply.sent) return;
            const parsed = favoriteSchema.safeParse(req.body);
            if (!parsed.success)
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: parsed.error.message,
                    },
                });
            const data = parsed.data;
            const metadata = jsonInput(data.metadata);
            const item = await prisma.userFavorite.upsert({
                where: {
                    userId_type_provider_providerId: {
                        userId: r.user!.id,
                        type: data.type,
                        provider: data.provider ?? "",
                        providerId: data.providerId ?? data.title,
                    },
                },
                update: {
                    title: data.title,
                    artistName: data.artistName ?? null,
                    albumTitle: data.albumTitle ?? null,
                    artwork: data.artwork ?? null,
                    sourceUrl: data.sourceUrl ?? null,
                    metadata,
                },
                create: {
                    userId: r.user!.id,
                    type: data.type,
                    provider: data.provider ?? "",
                    providerId: data.providerId ?? data.title,
                    title: data.title,
                    artistName: data.artistName ?? null,
                    albumTitle: data.albumTitle ?? null,
                    artwork: data.artwork ?? null,
                    sourceUrl: data.sourceUrl ?? null,
                    metadata,
                },
            });
            return { item };
        },
    );

    app.delete("/api/v1/library/favorites/:id", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const { id } = req.params as { id: string };
        await prisma.userFavorite.deleteMany({
            where: { id, userId: r.user!.id },
        });
        return { ok: true };
    });

    app.get("/api/v1/history", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const parsed = z
            .object({
                limit: z.coerce.number().int().min(1).max(200).default(50),
            })
            .safeParse(req.query);
        if (!parsed.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: "Invalid limit" },
            });
        const items = await prisma.listeningHistory.findMany({
            where: { userId: r.user!.id },
            orderBy: { playedAt: "desc" },
            take: parsed.data.limit,
        });
        return { items };
    });

    app.post(
        "/api/v1/history",
        { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const r = req as AuthedRequest;
            await requireUser(r, reply);
            if (reply.sent) return;
            const parsed = historySchema.safeParse(req.body);
            if (!parsed.success)
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: parsed.error.message,
                    },
                });
            const data = parsed.data;
            const userId = r.user!.id;
            // Locking the user's row serializes duplicate checks with inserts from other requests/servers.
            const outcome = await prisma.$transaction(async (tx) => {
                await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
                // Deduplicate: same user/track played within the last 60s updates the existing row.
                const recent = await tx.listeningHistory.findFirst({
                    where: {
                        userId,
                        title: data.title,
                        artistName: data.artistName,
                        playedAt: { gt: new Date(Date.now() - 60_000) },
                    },
                    orderBy: { playedAt: "desc" },
                });
                if (recent) {
                    const item = await tx.listeningHistory.update({
                        where: { id: recent.id },
                        data: {
                            completionPercent: Math.max(
                                recent.completionPercent,
                                data.completionPercent,
                            ),
                            playDurationSeconds: Math.max(
                                recent.playDurationSeconds,
                                data.playDurationSeconds,
                            ),
                            skipped: recent.skipped || data.skipped,
                        },
                    });
                    return { item, deduped: true };
                }
                const item = await tx.listeningHistory.create({
                    data: {
                        userId,
                        provider: data.provider ?? null,
                        providerId: data.providerId ?? null,
                        title: data.title,
                        artistName: data.artistName,
                        albumTitle: data.albumTitle ?? null,
                        artwork: data.artwork ?? null,
                        duration: data.duration,
                        completionPercent: data.completionPercent,
                        playDurationSeconds: data.playDurationSeconds,
                        skipped: data.skipped,
                        metadata: data.sourceUrl
                            ? { sourceUrl: data.sourceUrl }
                            : undefined,
                    },
                });
                return { item, deduped: false };
            });
            return reply
                .code(outcome.deduped ? 200 : 201)
                .send(outcome);
        },
    );

    app.delete("/api/v1/history", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const userId = r.user!.id;
        await prisma.$transaction([
            prisma.listeningHistory.deleteMany({ where: { userId } }),
            // Mixes are made from the history, so they go with it.
            prisma.dailyMix.deleteMany({ where: { userId } }),
        ]);
        return { ok: true };
    });
}
