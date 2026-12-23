import "dotenv/config";
import { z } from "zod";

const bool = z.preprocess((v) => {
    if (typeof v === "boolean") return v;
    if (typeof v === "string")
        return ["1", "true", "yes", "on"].includes(v.toLowerCase());
    return false;
}, z.boolean());

const PLACEHOLDER = /^(GENERATE_SECURE_SECRET|YOUR_.*|CHANGEME|CHANGE_ME|REPLACE_ME)$/i;
export const looksLikePlaceholder = (value: string) => {
    const text = value.trim();
    return !text || PLACEHOLDER.test(text) || /^<.*>$/.test(text);
};

const requiredValue = (name: string) =>
    z.string().refine((v) => !looksLikePlaceholder(v), `${name} is required and must not be a placeholder`);

/** Optional secret/token fields: empty means "not configured"; bad placeholders/weak values are rejected. */
const optionalSecret = z
    .string()
    .optional()
    .default("")
    .superRefine((v, ctx) => {
        const value = v.trim();
        if (!value) return;
        if (looksLikePlaceholder(value))
            ctx.addIssue({ code: "custom", message: "must not be a placeholder" });
        else if (value.length < 16)
            ctx.addIssue({ code: "custom", message: "must be at least 16 characters" });
    })
    .transform((v) => v.trim());

const requiredSecret = (name: string) =>
    z.string().refine(
        (v) => !looksLikePlaceholder(v) && v.trim().length >= 16,
        `${name} is required, must be at least 16 characters, and must not be a placeholder`,
    );

const strongSecret = (name: string) =>
    z
        .string()
        .optional()
        .default("")
        .refine(
            (v) => !v.trim() || (!looksLikePlaceholder(v) && v.trim().length >= 16),
            `${name} must be at least 16 characters and must not be a placeholder`,
        );

const schema = z.object({
    PORT: z.coerce.number().default(3000),
    NODE_ENV: z.string().default("development"),
    API_SECRET: strongSecret("API_SECRET"),
    EMAIL_TOKEN_SECRET: strongSecret("EMAIL_TOKEN_SECRET"),
    OAUTH_TOKEN_ENCRYPTION_KEY: strongSecret("OAUTH_TOKEN_ENCRYPTION_KEY"),
    CORS_ORIGIN: z.string().optional().default("*"),
    API_KEY_REQUIRED: bool.optional().default(false),

    DATABASE_URL: requiredValue("DATABASE_URL"),
    REDIS_URL: z.string().optional().default(""),
    UPSTASH_REDIS_REST_URL: z.string().optional().default(""),
    UPSTASH_REDIS_REST_TOKEN: optionalSecret,

    JAMENDO_CLIENT_ID: requiredValue("JAMENDO_CLIENT_ID"),
    JAMENDO_CLIENT_SECRET: optionalSecret,
    JAMENDO_REDIRECT_URI: z.string().optional().default(""),

    LAVALINK_HOST: z.string().default("lavalink.aaryn.lat"),
    LAVALINK_PORT: z.coerce.number().default(2334),
    LAVALINK_PASSWORD: requiredSecret("LAVALINK_PASSWORD"),
    LAVALINK_REGION: z.string().default("us_east"),
    LAVALINK_IDENTIFIER: z.string().default("main"),
    LAVALINK_SECURE: bool.optional().default(false),
    // Asked before Lavalink when Monochrome has no sound. Leave empty to skip it.
    NODELINK_URL: z.string().optional().default(""),
    NODELINK_PASSWORD: optionalSecret,
    SEARCH_PROVIDERS: z.string().optional().default(""),

    SPOTIFY_CLIENT_ID: z.string().optional().default(""),
    SPOTIFY_CLIENT_SECRET: optionalSecret,

    MONOCHROME_API_KEY: optionalSecret,
    MONOCHROME_API_BASE: z
        .string()
        .optional()
        .default("https://conductor.monochrome.st"),

    // LRCLIB server-side app key (optional; registered apps get higher rate limits).
    // Server-side apps authenticate with the secret key alone, not the public app id.
    LRCLIB_API_KEY: optionalSecret,

    GOOGLE_CLIENT_ID: z.string().optional().default(""),
    GOOGLE_CLIENT_SECRET: optionalSecret,
    GOOGLE_REDIRECT_URI: z.string().optional().default(""),

    DISCORD_CLIENT_ID: z.string().optional().default(""),
    DISCORD_CLIENT_SECRET: optionalSecret,
    DISCORD_REDIRECT_URI: z.string().optional().default(""),

    RESEND_API_KEY: optionalSecret,
    EMAIL_FROM: z.string().optional().default("Vira <hello@vira.wtf>"),
    API_PUBLIC_URL: z.string().optional().default(""),

    APP_WEB_URL: z.string().optional().default("https://open.vira.wtf"),

    AVATARS_DIR: z.string().optional().default(""),
    RELEASES_DIR: z.string().optional().default(""),
    VIRA_PYTHON: z.string().optional().default(""),
    VIRA_YTDLP_COOKIES: z.string().optional().default(""),

    GITHUB_WEBHOOK_SECRET: optionalSecret,
    DISCORD_BOT_TOKEN: optionalSecret,
    GIT_LOG_CHANNEL_ID: z.string().optional().default(""),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
    const msg = parsed.error.issues
        .map((i) => `${i.path.join(".")}: ${i.message}`)
        .join("; ");
    console.error(`[config] Invalid environment: ${msg}`);
    throw new Error(`Invalid environment: ${msg}`);
}

const e = parsed.data;

export const env = {
    port: e.PORT,
    nodeEnv: e.NODE_ENV,
    isProd: e.NODE_ENV === "production",
    apiSecret: e.API_SECRET,
    emailTokenSecret: e.EMAIL_TOKEN_SECRET,
    oauthTokenEncryptionKey: e.OAUTH_TOKEN_ENCRYPTION_KEY,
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
    nodelink: {
        url: e.NODELINK_URL.replace(/\/+$/, ""),
        password: e.NODELINK_PASSWORD,
    },
    searchProviders: e.SEARCH_PROVIDERS
        ? e.SEARCH_PROVIDERS.split(",")
              .map((s) => s.trim().toLowerCase())
              .filter(Boolean)
        : null,
    spotify: {
        clientId: e.SPOTIFY_CLIENT_ID,
        clientSecret: e.SPOTIFY_CLIENT_SECRET,
    },
    monochrome: {
        apiKey: e.MONOCHROME_API_KEY,
        apiBase: e.MONOCHROME_API_BASE.replace(/\/+$/, ""),
    },
    lyrics: {
        lrclibApiKey: e.LRCLIB_API_KEY,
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
    apiPublicUrl: e.API_PUBLIC_URL.replace(/\/+$/, ""),
    /** Where people reach this API, for links in emails. */
    publicUrl: (e.API_PUBLIC_URL || "https://api.vira.wtf").replace(/\/+$/, ""),
    appWebUrl: e.APP_WEB_URL,
    paths: { avatars: e.AVATARS_DIR, releases: e.RELEASES_DIR },
    ytDlp: { python: e.VIRA_PYTHON, cookiesFile: e.VIRA_YTDLP_COOKIES },
    github: {
        webhookSecret: e.GITHUB_WEBHOOK_SECRET,
        botToken: e.DISCORD_BOT_TOKEN,
        logChannelId: e.GIT_LOG_CHANNEL_ID,
    },
};

export function publicConfig() {
    return {
        jamendoClientIdConfigured: Boolean(env.jamendo.clientId),
        jamendoClientSecretConfigured:
            Boolean(env.jamendo.clientSecret) &&
            !env.jamendo.clientSecret.includes("LOAD_FROM_"),
        jamendoRedirectUriConfigured:
            Boolean(env.jamendo.redirectUri) &&
            !env.jamendo.redirectUri.includes("YOUR_REGISTERED"),
        lavalinkConfigured: Boolean(
            env.lavalink.host &&
            env.lavalink.password &&
            !env.lavalink.password.includes("YOUR_"),
        ),
        emailConfigured: Boolean(env.email.resendKey),
        monochromeConfigured: Boolean(
            env.monochrome.apiKey && env.monochrome.apiKey.startsWith("mk."),
        ),
    };
}
