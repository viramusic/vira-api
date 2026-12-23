import pino from "pino";
import { env } from "./env.js";

export const logger = pino({
  name: "vira-music-api",
  level: env.isProd ? "info" : "debug",
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.x-api-key",
      "config.lavalink.password",
      "config.jamendo.clientSecret",
      "env.DATABASE_URL",
      "env.REDIS_URL",
      "env.LAVALINK_PASSWORD",
      "env.NODELINK_PASSWORD",
      "env.JAMENDO_CLIENT_SECRET",
      "env.API_SECRET",
    ],
    censor: "[REDACTED]",
  },
});
