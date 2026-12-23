import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../db/prisma.js";
import { sendError } from "../http/errors.js";
import { requireUser, type AuthedRequest } from "../middleware/auth.js";
import {
    updateCachedUser,
    parseUsername,
} from "../services/authService.js";
import {
    readAvatar,
    removeAvatar,
    saveAvatar,
} from "../services/avatarService.js";
import {
    getMixes,
    getMixSeeds,
    mixesSchema,
    saveMixes,
} from "../services/myMixesService.js";
import {
    getLastPlayback,
    getNowPlaying,
    playbackReport,
    reportNowPlaying,
    saveLastPlayback,
    watchNowPlaying,
} from "../services/nowPlayingService.js";
import { openStream } from "./listen.js";
import { safeClientMessage } from "../http/errors.js";
import { normalizeUsernameKey } from "../services/username.js";
import {
    jsonInput,
    preferencesSchema,
} from "../services/validation.js";

const optionalSettingText = z.string().max(80).optional();

const settingsFields = z.object({
    theme: optionalSettingText,
    accent: optionalSettingText,
    autoplay: z.boolean().optional(),
    explicitFilter: z.boolean().optional(),
    preferredQuality: optionalSettingText,
    notificationsEnabled: z.boolean().optional(),
    volume: z.number().min(0).max(1).optional(),
});

export function registerMeRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    // My Mixes, the same on every device: today's mixes, and the artists to make any missing ones from.
    app.get("/api/v1/me/mixes", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const [mixes, seeds] = await Promise.all([
            getMixes(r.user!.id),
            getMixSeeds(r.user!.id),
        ]);
        return { mixes, seeds };
    });
    app.put(
        "/api/v1/me/mixes",
        { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const r = req as AuthedRequest;
            await requireUser(r, reply);
            if (reply.sent) return;
            const body = mixesSchema.safeParse(req.body);
            if (!body.success)
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: "Those mixes can't be saved",
                    },
                });
            return { mixes: await saveMixes(r.user!.id, body.data.mixes) };
        },
    );

    app.get("/api/v1/me/onboarding", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        let settings = await prisma.userSettings.findUnique({
            where: { userId: r.user!.id },
        });
        if (!settings) {
            // Existing accounts (created before onboarding) should not be forced into onboarding.
            const user = await prisma.user.findUnique({
                where: { id: r.user!.id },
                select: { createdAt: true },
            });
            const [playlistCount, historyCount] = await Promise.all([
                prisma.playlist.count({ where: { userId: r.user!.id } }),
                prisma.listeningHistory.count({
                    where: { userId: r.user!.id },
                }),
            ]);
            const isExistingAccount =
                !!user &&
                (Date.now() - new Date(user.createdAt).getTime() >
                    10 * 60 * 1000 ||
                    playlistCount > 0 ||
                    historyCount > 0);
            settings = await prisma.userSettings.upsert({
                where: { userId: r.user!.id },
                update: {},
                create: {
                    userId: r.user!.id,
                    onboardingCompleted: isExistingAccount,
                    onboardingCompletedAt: isExistingAccount
                        ? new Date()
                        : null,
                    onboardingStep: 0,
                },
            });
        }
        return {
            onboardingCompleted: settings.onboardingCompleted,
            onboardingStep: settings.onboardingStep ?? 0,
            onboardingCompletedAt: settings.onboardingCompletedAt,
            musicPreferences: settings.musicPreferences ?? null,
            settings: {
                theme: settings.theme,
                accent: settings.accent,
                autoplay: settings.autoplay,
                explicitFilter: settings.explicitFilter,
                preferredQuality: settings.preferredQuality,
                notificationsEnabled: settings.notificationsEnabled,
                volume: settings.volume,
            },
        };
    });

    app.put("/api/v1/me/onboarding", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const body = z
            .object({
                onboardingCompleted: z.boolean().optional(),
                onboardingStep: z.number().int().min(0).max(20).optional(),
                musicPreferences: preferencesSchema,
                settings: settingsFields.optional(),
            })
            .safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: body.error.message },
            });
        const data = body.data;
        const existing = await prisma.userSettings.upsert({
            where: { userId: r.user!.id },
            update: {},
            create: { userId: r.user!.id },
        });
        const updated = await prisma.userSettings.update({
            where: { userId: r.user!.id },
            data: {
                onboardingCompleted:
                    data.onboardingCompleted ?? existing.onboardingCompleted,
                onboardingStep:
                    data.onboardingStep ?? existing.onboardingStep,
                onboardingCompletedAt:
                    data.onboardingCompleted === true
                        ? (existing.onboardingCompletedAt ?? new Date())
                        : data.onboardingCompleted === false
                          ? null
                          : existing.onboardingCompletedAt,
                musicPreferences:
                    data.musicPreferences !== undefined
                        ? jsonInput(data.musicPreferences)
                        : (existing.musicPreferences as any),
                theme: data.settings?.theme ?? existing.theme,
                accent: data.settings?.accent ?? existing.accent,
                autoplay: data.settings?.autoplay ?? existing.autoplay,
                explicitFilter:
                    data.settings?.explicitFilter ?? existing.explicitFilter,
                preferredQuality:
                    data.settings?.preferredQuality ??
                    existing.preferredQuality,
                notificationsEnabled:
                    data.settings?.notificationsEnabled ??
                    existing.notificationsEnabled,
                volume: data.settings?.volume ?? existing.volume,
            },
        });
        return {
            onboardingCompleted: updated.onboardingCompleted,
            onboardingStep: updated.onboardingStep,
            onboardingCompletedAt: updated.onboardingCompletedAt,
            musicPreferences: updated.musicPreferences ?? null,
            settings: {
                theme: updated.theme,
                accent: updated.accent,
                autoplay: updated.autoplay,
                explicitFilter: updated.explicitFilter,
                preferredQuality: updated.preferredQuality,
                notificationsEnabled: updated.notificationsEnabled,
                volume: updated.volume,
            },
        };
    });

    app.get("/api/v1/me/settings", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const settings = await prisma.userSettings.upsert({
            where: { userId: r.user!.id },
            update: {},
            create: { userId: r.user!.id },
        });
        return { settings };
    });

    app.put("/api/v1/me/settings", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const body = z
            .object({
                theme: optionalSettingText,
                accent: optionalSettingText,
                volume: z.number().min(0).max(1).optional(),
                explicitFilter: z.boolean().optional(),
                autoplay: z.boolean().optional(),
                crossfadeSeconds: z.number().int().min(0).max(12).optional(),
                preferredQuality: optionalSettingText,
                notificationsEnabled: z.boolean().optional(),
                preferences: preferencesSchema,
            })
            .safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: body.error.message },
            });
        const data = body.data;
        const update: Record<string, unknown> = { ...data };
        delete update.preferences;
        if (data.preferences !== undefined)
            update.preferences = jsonInput(data.preferences);
        const settings = await prisma.userSettings.upsert({
            where: { userId: r.user!.id },
            update: update as any,
            create: { userId: r.user!.id, ...(update as any) },
        });
        return { settings };
    });

    // What's playing on the person's other devices (desktop app, web player).
    app.get("/api/v1/me/now-playing", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        return {
            nowPlaying: getNowPlaying(r.user!.id),
            last: await getLastPlayback(r.user!.id).catch(() => null),
        };
    });

    // A live feed of the person's playback, so a device that's been taken over pauses at once
    // instead of on its next 10-second check-in. Server-sent events over a normal authed request.
    app.get(
        "/api/v1/me/now-playing/stream",
        { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const r = req as AuthedRequest;
            await requireUser(r, reply);
            if (reply.sent) return;
            let stop = () => {};
            const { send } = openStream(req, reply, () => stop());
            send({ nowPlaying: getNowPlaying(r.user!.id) });
            stop = watchNowPlaying(r.user!.id, (np) =>
                send({ nowPlaying: np }),
            );
        },
    );

    app.put(
        "/api/v1/me/now-playing",
        { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const r = req as AuthedRequest;
            await requireUser(r, reply);
            if (reply.sent) return;
            const body = playbackReport.safeParse(req.body);
            if (!body.success)
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: body.error.message,
                    },
                });
            const { start, ...report } = body.data;
            const result = reportNowPlaying(r.user!.id, report, start);
            if (result.active)
                await saveLastPlayback(r.user!.id, report).catch(() => {});
            return result;
        },
    );

    // Display name, saved on the account so it follows the person to every device.
    app.patch("/api/v1/me", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const body = z
            .object({ username: z.string().trim().min(1).max(40) })
            .safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({
                error: {
                    code: "BAD_REQUEST",
                    message: "Use 1 to 40 letters, numbers, spaces, dots, dashes or underscores.",
                },
            });
        let username: string;
        try {
            username = parseUsername(body.data.username);
        } catch (err) {
            return sendError(req, reply, err);
        }
        const usernameKey = normalizeUsernameKey(username);
        const current = await prisma.user.findUnique({
            where: { id: r.user!.id },
            select: { usernameKey: true },
        });
        if (current?.usernameKey !== usernameKey) {
            const taken = await prisma.user.findUnique({
                where: { usernameKey },
                select: { id: true },
            });
            if (taken && taken.id !== r.user!.id)
                return reply.code(409).send({
                    error: {
                        code: "USERNAME_TAKEN",
                        message: "That username is already taken.",
                    },
                });
        }
        try {
            await prisma.user.update({
                where: { id: r.user!.id },
                data: { username, usernameKey },
            });
        } catch (err) {
            const e = err as { code?: string; meta?: { target?: unknown } };
            if (
                e?.code === "P2002" &&
                /username/i.test(JSON.stringify(e.meta?.target ?? ""))
            )
                return reply.code(409).send({
                    error: {
                        code: "USERNAME_TAKEN",
                        message: "That username is already taken.",
                    },
                });
            throw err;
        }
        updateCachedUser(r.user!.id, { username });
        return { username };
    });

    // Profile pictures. The app shrinks the picture to a small square before sending it.
    app.put(
        "/api/v1/me/avatar",
        { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const r = req as AuthedRequest;
            await requireUser(r, reply);
            if (reply.sent) return;
            const body = z
                .object({ image: z.string().max(800_000) })
                .safeParse(req.body);
            if (!body.success)
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: "That picture is too big",
                    },
                });
            let url: string;
            try {
                url = await saveAvatar(r.user!.id, body.data.image);
            } catch (err) {
                const message = safeClientMessage(err);
                if (!message) req.log.error({ err }, "Avatar save failed");
                return reply.code(400).send({
                    error: {
                        code: "BAD_IMAGE",
                        message: message || "That picture can't be used",
                    },
                });
            }
            const before = await prisma.user.findUnique({
                where: { id: r.user!.id },
                select: { profileImage: true },
            });
            await prisma.user.update({
                where: { id: r.user!.id },
                data: { profileImage: url },
            });
            updateCachedUser(r.user!.id, { profileImage: url });
            await removeAvatar(before?.profileImage);
            return { profileImage: url };
        },
    );

    app.delete("/api/v1/me/avatar", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const before = await prisma.user.findUnique({
            where: { id: r.user!.id },
            select: { profileImage: true },
        });
        await prisma.user.update({
            where: { id: r.user!.id },
            data: { profileImage: null },
        });
        updateCachedUser(r.user!.id, { profileImage: null });
        await removeAvatar(before?.profileImage);
        return { profileImage: null };
    });

    app.get("/api/v1/avatars/:name", async (req, reply) => {
        const file = await readAvatar((req.params as { name: string }).name);
        if (!file)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "No such picture" },
            });
        // Each upload gets a new name, so the file never changes and can be cached for good.
        return reply
            .header("Content-Type", file.type)
            .header("Cache-Control", "public, max-age=31536000, immutable")
            .header("X-Content-Type-Options", "nosniff")
            .send(file.bytes);
    });
}
