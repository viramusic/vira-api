import pino from "pino";
import { env } from "./env.js";

export const logger = pino({
    name: "vira-music-api",
    level: env.isProd ? "info" : "debug",
    redact: {
        paths: [
            "req.headers.authorization",
            "req.headers.cookie",
            "req.headers.x-api-key",
            "req.headers.x-admin-secret",
            "config.lavalink.password",
            "config.jamendo.clientSecret",
            "config.oauthTokenEncryptionKey",
            "env.DATABASE_URL",
            "env.REDIS_URL",
            "env.UPSTASH_REDIS_REST_TOKEN",
            "env.LAVALINK_PASSWORD",
            "env.NODELINK_PASSWORD",
            "env.JAMENDO_CLIENT_SECRET",
            "env.RESEND_API_KEY",
            "env.SPOTIFY_CLIENT_SECRET",
            "env.GOOGLE_CLIENT_SECRET",
            "env.DISCORD_CLIENT_SECRET",
            "env.GITHUB_WEBHOOK_SECRET",
            "env.DISCORD_BOT_TOKEN",
            "env.API_SECRET",
            "env.EMAIL_TOKEN_SECRET",
            "env.OAUTH_TOKEN_ENCRYPTION_KEY",
            "err.config.headers.Authorization",
            "err.request.headers.Authorization",
        ],
        censor: "[REDACTED]",
    },
});
