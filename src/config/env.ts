import "dotenv/config";
import { z } from "zod";

const bool = z.preprocess((v) => {
  if (typeof v === "boolean") return v;
  if (typeof v === "string") return ["1", "true", "yes", "on"].includes(v.toLowerCase());
  return false;
}, z.boolean());

const schema = z.object({
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z.string().default("development"),
  API_SECRET: z.string().optional().default(""),
  CORS_ORIGIN: z.string().optional().default("*"),
  API_KEY_REQUIRED: bool.optional().default(false),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  REDIS_URL: z.string().optional().default(""),
  UPSTASH_REDIS_REST_URL: z.string().optional().default(""),
  UPSTASH_REDIS_REST_TOKEN: z.string().optional().default(""),

  JAMENDO_CLIENT_ID: z.string().min(1, "JAMENDO_CLIENT_ID is required"),
  JAMENDO_CLIENT_SECRET: z.string().optional().default(""),
  JAMENDO_REDIRECT_URI: z.string().optional().default(""),

  LAVALINK_HOST: z.string().default("lavalink.aaryn.lat"),
  LAVALINK_PORT: z.coerce.number().default(2334),
  LAVALINK_PASSWORD: z.string().min(1, "LAVALINK_PASSWORD is required"),
  LAVALINK_REGION: z.string().default("us_east"),
  LAVALINK_IDENTIFIER: z.string().default("main"),
  LAVALINK_SECURE: bool.optional().default(false),
  // Asked before Lavalink when Monochrome has no sound. Leave empty to skip it.
  NODELINK_URL: z.string().optional().default(""),
  NODELINK_PASSWORD: z.string().optional().default(""),
  SEARCH_PROVIDERS: z.string().optional().default(""),

  SPOTIFY_CLIENT_ID: z.string().optional().default(""),
  SPOTIFY_CLIENT_SECRET: z.string().optional().default(""),

  MONOCHROME_API_KEY: z.string().optional().default(""),
  MONOCHROME_API_BASE: z.string().optional().default("https://conductor.monochrome.st"),

  GOOGLE_CLIENT_ID: z.string().optional().default(""),
  GOOGLE_CLIENT_SECRET: z.string().optional().default(""),
  GOOGLE_REDIRECT_URI: z.string().optional().default(""),

  DISCORD_CLIENT_ID: z.string().optional().default(""),
  DISCORD_CLIENT_SECRET: z.string().optional().default(""),
  DISCORD_REDIRECT_URI: z.string().optional().default(""),

  RESEND_API_KEY: z.string().optional().default(""),
  EMAIL_FROM: z.string().optional().default("Vira <hello@vira.wtf>"),
  API_PUBLIC_URL: z.string().optional().default(""),

  APP_WEB_URL: z.string().optional().default("https://open.vira.wtf"),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const msg = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  console.error(`[config] Invalid environment: ${msg}`);
  throw new Error(`Invalid environment: ${msg}`);
}

const e = parsed.data;

export const env = {
  port: e.PORT,
  nodeEnv: e.NODE_ENV,
  isProd: e.NODE_ENV === "production",
  apiSecret: e.API_SECRET,
  corsOrigin: e.CORS_ORIGIN,
  apiKeyRequired: e.API_KEY_REQUIRED,
  databaseUrl: e.DATABASE_URL,
  redisUrl: e.REDIS_URL,
  upstashRedisRestUrl: e.UPSTASH_REDIS_REST_URL,
  upstashRedisRestToken: e.UPSTASH_REDIS_REST_TOKEN,
  jamendo: {
    clientId: e.JAMENDO_CLIENT_ID,
    clientSecret: e.JAMENDO_CLIENT_SECRET,
    redirectUri: e.JAMENDO_REDIRECT_URI,
  },
  lavalink: {
    host: e.LAVALINK_HOST,
    port: e.LAVALINK_PORT,
    password: e.LAVALINK_PASSWORD,
    region: e.LAVALINK_REGION,
    identifier: e.LAVALINK_IDENTIFIER,
    secure: e.LAVALINK_SECURE,
  },
  nodelink: { url: e.NODELINK_URL.replace(/\/+$/, ""), password: e.NODELINK_PASSWORD },
  searchProviders: e.SEARCH_PROVIDERS ? e.SEARCH_PROVIDERS.split(",").map(s => s.trim().toLowerCase()).filter(Boolean) : null,
  spotify: {
    clientId: e.SPOTIFY_CLIENT_ID,
    clientSecret: e.SPOTIFY_CLIENT_SECRET,
  },
  monochrome: {
    apiKey: e.MONOCHROME_API_KEY,
    apiBase: e.MONOCHROME_API_BASE.replace(/\/+$/, ""),
  },
  google: {
    clientId: e.GOOGLE_CLIENT_ID,
    clientSecret: e.GOOGLE_CLIENT_SECRET,
    redirectUri: e.GOOGLE_REDIRECT_URI,
  },
  discord: {
    clientId: e.DISCORD_CLIENT_ID,
    clientSecret: e.DISCORD_CLIENT_SECRET,
    redirectUri: e.DISCORD_REDIRECT_URI,
  },
  email: { resendKey: e.RESEND_API_KEY.trim(), from: e.EMAIL_FROM },
  /** Where people reach this API, for links in emails. */
  publicUrl: (e.API_PUBLIC_URL || "https://api.vira.wtf").replace(/\/+$/, ""),
  appWebUrl: e.APP_WEB_URL,
};

export function publicConfig() {
  return {
    jamendoClientIdConfigured: Boolean(env.jamendo.clientId),
    jamendoClientSecretConfigured: Boolean(env.jamendo.clientSecret) && !env.jamendo.clientSecret.includes("LOAD_FROM_"),
    jamendoRedirectUriConfigured: Boolean(env.jamendo.redirectUri) && !env.jamendo.redirectUri.includes("YOUR_REGISTERED"),
    lavalinkConfigured: Boolean(env.lavalink.host && env.lavalink.password && !env.lavalink.password.includes("YOUR_")),
    emailConfigured: Boolean(env.email.resendKey),
    monochromeConfigured: Boolean(env.monochrome.apiKey && env.monochrome.apiKey.startsWith("mk.")),
  };
}
