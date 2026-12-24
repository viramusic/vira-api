import Fastify, { type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { initCache } from "./cache/cache.js";
import { connectDb } from "./db/prisma.js";
import { errorResponse } from "./http/errors.js";
import {
    API_PREFIX,
    EMAIL_PREFIX,
    HOOKS_PREFIX,
    LEGACY_API_PREFIX,
} from "./http/prefixes.js";
import { requestSession, requireUser } from "./middleware/auth.js";
import { lavalink } from "./lavalink/client.js";
import { warmYtDlp } from "./providers/ytDlpWorker.js";
import {
    registerAccountRoutes,
    registerEmailRoutes,
} from "./routes/account.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerCatalogRoutes } from "./routes/catalog.js";
import { registerGitHubWebhook } from "./routes/githubWebhook.js";
import { registerHealthRoutes } from "./routes/health.js";
import {
    registerImportRoutes,
    registerLegacyImportRoutes,
} from "./routes/imports.js";
import { registerLibraryRoutes } from "./routes/library.js";
import { registerListenRoutes } from "./routes/listen.js";
import { registerLyricsRoutes } from "./routes/lyrics.js";
import { registerMediaRoutes } from "./routes/media.js";
import { registerMeRoutes } from "./routes/me.js";
import { registerPlaybackSocket } from "./routes/playbackSocket.js";
import { registerPlayerRoutes } from "./routes/player.js";
import { registerPlaylistRoutes } from "./routes/playlists.js";
import { registerResolveRoutes } from "./routes/resolve.js";
import {
    registerLegacySearchRoutes,
    registerSearchRoutes,
} from "./routes/search.js";
import { registerShareRoutes } from "./routes/share.js";
import { registerUpdateRoutes } from "./routes/updates.js";

export async function buildServer() {
    const app = Fastify({
        loggerInstance: logger,
        // Request URLs can carry one-time codes/tokens in their query string, so logging is done below without them.
        disableRequestLogging: true,
        // Same limit as MAX_ARTWORK_CHARS plus the surrounding JSON fields.
        bodyLimit: 1024 * 1024,
        // Behind a proxy on the same machine or private network, use the visitor's own address.
        // Otherwise everyone shares one rate limit.
        trustProxy: ["loopback", "uniquelocal"],
    });

    app.addHook("onResponse", async (req, reply) => {
        const rawPath = (req.url || "/").split("?")[0] || "/";
        const route = req.routeOptions?.url;
        req.log.info(
            {
                method: req.method,
                path: route && route !== "*" ? route : rawPath,
                statusCode: reply.statusCode,
                responseTime: Math.round(reply.elapsedTime),
            },
            "request completed",
        );
    });

    // Every failure leaves in the same shape, so clients only need one error parser.
    app.setNotFoundHandler((req, reply) => {
        // Never echo query strings: they may contain verify tokens or OAuth state.
        const path = (req.url || "").split("?")[0];
        return reply.code(404).send({
            error: {
                code: "NOT_FOUND",
                message: `Route ${req.method} ${path} not found`,
            },
        });
    });
    app.setErrorHandler((err, req, reply) => {
        if (reply.sent) return;
        const { status, code, message, log } = errorResponse(err);
        if (log) req.log.error({ err }, "Unhandled request error");
        return reply.code(status).send({ error: { code, message } });
    });

    await app.register(cors, {
        origin:
            env.corsOrigin === "*"
                ? true
                : env.corsOrigin.split(",").map((s) => s.trim()),
        // Browsers ask before each kind of request. Let them remember the answer for a day (Chrome keeps it two hours at most).
        maxAge: 86_400,
    });

    const rateKeys = new WeakMap<FastifyRequest, Promise<string>>();
    const rateKey = (req: FastifyRequest) => {
        let key = rateKeys.get(req);
        if (!key) {
            // Uses the same per-request session lookup as auth hooks; made-up tokens stay unauthenticated.
            key = requestSession(req)
                .then((s) => (s ? `u:${s.user.id}` : req.ip))
                .catch(() => req.ip);
            rateKeys.set(req, key);
        }
        return key;
    };
    // Signed-in people are counted by account, so several devices or people on one connection don't share a limit.
    await app.register(rateLimit, {
        // Only a real session counts as signed in, so a made-up token can't buy a fresh limit.
        max: async (req) => ((await rateKey(req)).startsWith("u:") ? 300 : 100),
        timeWindow: "1 minute",
        keyGenerator: rateKey,
    });

    // API routes declare paths relative to their scope; prefixes are set here and nowhere else.
    await app.register(
        (api) => {
            registerAccountRoutes(api);
            registerAuthRoutes(api);
            registerHealthRoutes(api);
            registerSearchRoutes(api);
            registerCatalogRoutes(api);
            registerResolveRoutes(api);
            registerMediaRoutes(api);
            registerLyricsRoutes(api);
            registerPlayerRoutes(api);
            registerLibraryRoutes(api);
            registerMeRoutes(api);
            registerPlaylistRoutes(api);
            registerImportRoutes(api);
            registerUpdateRoutes(api);
            registerShareRoutes(api);
            registerListenRoutes(api, requireUser);
        },
        { prefix: API_PREFIX },
    );
    // Older app builds keep their existing /api/... addresses.
    await app.register(
        (legacy) => {
            registerLegacySearchRoutes(legacy);
            registerLegacyImportRoutes(legacy);
        },
        { prefix: LEGACY_API_PREFIX },
    );
    await app.register(registerEmailRoutes, { prefix: EMAIL_PREFIX });
    await app.register(
        async (hooks) => {
            await registerGitHubWebhook(hooks);
        },
        { prefix: HOOKS_PREFIX },
    );
    registerPlaybackSocket(app);

    return app;
}

export async function startServer() {
    initCache();
    warmYtDlp();
    await connectDb();
    // Lavalink connection is best-effort (password may not be configured in local dev)
    void lavalink
        .connect()
        .catch((err) =>
            logger.warn({ err }, "Lavalink initial connect failed"),
        );
    const app = await buildServer();
    await app.listen({ port: env.port, host: "0.0.0.0" });
    logger.info(`Vira Music API listening on http://0.0.0.0:${env.port}`);
    return app;
}
