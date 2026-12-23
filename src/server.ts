import { registerArtistCatalog } from "./services/artistCatalog.js";
import { registerGitHubWebhook } from "./routes/githubWebhook.js";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { startAppleImportStream } from "./appleImportStream.js";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { env, publicConfig } from "./config/env.js";
import { logger } from "./config/logger.js";
import { cacheStatus, initCache } from "./cache/cache.js";
import { connectDb, dbHealth, prisma } from "./db/prisma.js";
import { providersStatus, getProvider } from "./providers/index.js";
import { getSimilarTracks, searchTracks, searchArtists, searchAlbums } from "./services/searchService.js";
import { Readable } from "node:stream";
import { findMusicVideo, getVideoStreams, openMedia } from "./services/videoService.js";
import { cached } from "./cache/cache.js";
import { isNewer, latestRelease, openRelease } from "./services/updateService.js";
import { mapLavalinkTrack } from "./providers/lavalink.js";
import { getTrackById, resolvePlayback } from "./services/resolveService.js";
import { lavalink } from "./lavalink/client.js";
import { extractVideoId } from "./providers/youtubeStream.js";
import { warmYtDlp, ytDlpStatus } from "./providers/ytDlpWorker.js";
import { importSpotifyPlaylist } from "./providers/spotifyImport.js";
import { trackMatchKey, normalizeMatchText } from "./providers/appleMusicImport.js";
import { importPlaylistFromUrl, parseImportUrl, SOURCE_LABEL, type ImportSource } from "./providers/playlistImport.js";
import { registerEmail, loginEmail, logoutByToken, getUserBySessionToken, updateCachedUser, linkOAuthAccount, signInOAuth, type OAuthProfile } from "./services/authService.js";
import { requireUser, optionalUser, type AuthedRequest } from "./middleware/auth.js";
import { readAvatar, removeAvatar, saveAvatar } from "./services/avatarService.js";
import { monochromeProvider } from "./providers/monochrome.js";
import { openStream, registerListenRoutes } from "./routes/listen.js";
import { registerAccountRoutes } from "./routes/account.js";
import { getMixes, getMixSeeds, mixesSchema, saveMixes } from "./services/myMixesService.js";
import { getLastPlayback, getNowPlaying, reportNowPlaying, saveLastPlayback, watchNowPlaying } from "./services/nowPlayingService.js";
import { z } from "zod";
import crypto from "node:crypto";

function hashKey(key: string) {
  return crypto.createHash("sha256").update(key).digest("hex");
}

export async function buildServer() {
  const app = Fastify({
    loggerInstance: logger,
    // Behind a proxy on the same machine or private network, use the visitor's own address.
    // Otherwise everyone shares one rate limit.
    trustProxy: ["loopback", "uniquelocal"],
  });

  await app.register(cors, {
    origin: env.corsOrigin === "*" ? true : env.corsOrigin.split(",").map(s => s.trim()),
    // Browsers ask before each kind of request. Let them remember the answer for a day (Chrome keeps it two hours at most).
    maxAge: 86_400,
  });
  const rateKeys = new WeakMap<FastifyRequest, Promise<string>>();
  const rateKey = (req: FastifyRequest) => {
    let key = rateKeys.get(req);
    if (!key) {
      const auth = String(req.headers.authorization || "");
      key = auth.startsWith("Bearer ")
        ? getUserBySessionToken(auth.slice(7).trim()).then((s) => (s ? `u:${s.user.id}` : req.ip)).catch(() => req.ip)
        : Promise.resolve(req.ip);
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
  await app.register(swagger, {
    openapi: {
      info: { title: "Vira Music API", version: "1.0.0", description: "Unified music API for Vira (Jamendo, MusicBrainz, Lavalink)." },
      servers: [{ url: `http://localhost:${env.port}` }],
      components: {
        securitySchemes: {
          ApiKeyAuth: { type: "apiKey", in: "header", name: "x-api-key" }
        }
      }
    }
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });

  // Simple API key auth (optional by env; always enforced for key management endpoints)
  app.addHook("preHandler", async (req, reply) => {
    const path = (req.routeOptions.url || req.url || "").toString();
    if (
      path === "/api/v1/health" ||
      path.startsWith("/docs") ||
      path.startsWith("/api/v1/auth") ||
      path === "/api/import/apple-music" ||
      path.startsWith("/email/") ||
      path.startsWith("/hooks/") // checked by its own signature
    ) return;
    if (!env.apiKeyRequired) return;
    // Allow user session bearer tokens through (auth middleware enforces per-route).
    const auth = String(req.headers.authorization || "");
    if (auth.startsWith("Bearer ") && !req.headers["x-api-key"]) return;
    const key = (req.headers["x-api-key"] as string) || auth.replace(/^Bearer\s+/i, "");
    if (!key) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "API key required" } });
    const record = await prisma.apiKey.findUnique({ where: { keyHash: hashKey(key) } }).catch(() => null);
    if (!record || !record.active || record.revokedAt) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Invalid API key" } });
    await prisma.apiKey.update({ where: { id: record.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
  });

  const qSchema = z.object({
    q: z.string().min(1),
    limit: z.coerce.number().int().min(1).max(50).optional().default(20),
    offset: z.coerce.number().int().min(0).optional().default(0),
    provider: z.string().optional(),
    providers: z.string().optional(),
  });
  const parseProviders = (q: { provider?: string; providers?: string }) => {
    // Apps before 0.3.1 ask for lavalink, because their player can only play YouTube songs. Newer ones ask for nothing and get SEARCH_PROVIDERS.
    const raw = q.providers || q.provider;
    if (raw) return raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
    return env.searchProviders && env.searchProviders.length > 0 ? env.searchProviders : null;
  };

  // Auth
  registerAccountRoutes(app);
  // Apps that can wait for the email say so with `verify`. Older ones show this as the reason they can't sign in yet.
  const mustVerify = (email: string) => `Confirm your email first. Open the link we sent to ${email}, then sign in.`;

  app.post("/api/v1/auth/register", { config: { rateLimit: { max: 20, timeWindow: "1 hour" } } }, async (req, reply) => {
    const body = z.object({
      email: z.string().email(),
      password: z.string().min(8).max(200),
      username: z.string().min(1).max(40).optional(),
      verify: z.boolean().optional(),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    try {
      const result = await registerEmail(body.data);
      if (!result.user.emailVerified && !body.data.verify) return reply.code(403).send({ error: { code: "EMAIL_NOT_VERIFIED", message: mustVerify(result.user.email) } });
      return reply.code(201).send(result);
    } catch (err: any) {
      return reply.code(err?.statusCode || 500).send({ error: { code: "AUTH_ERROR", message: err?.message || "Registration failed" } });
    }
  });

  app.post("/api/v1/auth/login", async (req, reply) => {
    const body = z.object({ email: z.string().email(), password: z.string().min(1).max(200), verify: z.boolean().optional() }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    try {
      const result = await loginEmail(body.data);
      if (!result.user.emailVerified && !body.data.verify) return reply.code(403).send({ error: { code: "EMAIL_NOT_VERIFIED", message: mustVerify(result.user.email) } });
      return result;
    } catch (err: any) {
      return reply.code(err?.statusCode || 500).send({ error: { code: "AUTH_ERROR", message: err?.message || "Login failed" } });
    }
  });

  app.post("/api/v1/auth/logout", async (req, reply) => {
    const header = String(req.headers.authorization || "");
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (token) await logoutByToken(token).catch(() => {});
    return { ok: true };
  });

  app.get("/api/v1/auth/me", async (req, reply) => {
    const header = String(req.headers.authorization || "");
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Missing auth token" } });
    const session = await getUserBySessionToken(token);
    if (!session) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Invalid or expired session" } });
    return { user: session.user };
  });


  // OAuth (Google / Discord)
  const oauthStates = new Map<string, { provider: string; redirectTo: string; verify: boolean; createdAt: number }>();
  const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
  function cleanOauthStates() {
    const now = Date.now();
    for (const [k, v] of oauthStates) if (now - v.createdAt > OAUTH_STATE_TTL_MS) oauthStates.delete(k);
  }
  function oauthRedirectUri(provider: "google" | "discord") {
    const configured = provider === "google" ? env.google.redirectUri : env.discord.redirectUri;
    if (configured) return configured;
    // default to local API callback
    const base = process.env.API_PUBLIC_URL || `http://localhost:${env.port}`;
    return `${base}/api/v1/auth/oauth/${provider}/callback`;
  }

  // The session token is sent to this address, so only accept Vira's own origins.
  // No trailing slash: the callback appends "/#..." or "/?...".
  // The desktop app listens on a random local port with a secret path.
  const DESKTOP_REDIRECT = /^http:\/\/127\.0\.0\.1:\d{2,5}\/[a-zA-Z0-9]{32,64}$/;
  function safeRedirect(requested: unknown) {
    if (DESKTOP_REDIRECT.test(String(requested || ""))) return String(requested);
    const fallback = (env.appWebUrl || "https://open.vira.wtf").replace(/\/+$/, "");
    const url = String(requested || "").replace(/\/+$/, "");
    const allowed = [fallback, "https://open.vira.wtf", "http://localhost:1420", "http://tauri.localhost", "https://tauri.localhost", "tauri://localhost"];
    return allowed.includes(url) ? url : fallback;
  }

  app.get("/api/v1/auth/oauth/:provider/start", async (req, reply) => {
    const { provider } = req.params as { provider: string };
    if (provider !== "google" && provider !== "discord") return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "Unsupported provider" } });
    const redirectTo = safeRedirect((req.query as any)?.redirect);
    cleanOauthStates();
    const state = crypto.randomBytes(24).toString("hex");
    oauthStates.set(state, { provider, redirectTo, verify: (req.query as any)?.verify === "1", createdAt: Date.now() });

    if (provider === "google") {
      if (!env.google.clientId || !env.google.clientSecret) return reply.code(400).send({ error: { code: "NOT_CONFIGURED", message: "Google OAuth is not configured on the server (GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET)." } });
      const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      u.searchParams.set("client_id", env.google.clientId);
      u.searchParams.set("redirect_uri", oauthRedirectUri("google"));
      u.searchParams.set("response_type", "code");
      u.searchParams.set("scope", "openid email profile");
      u.searchParams.set("state", state);
      u.searchParams.set("prompt", "select_account");
      u.searchParams.set("access_type", "online");
      return { url: u.toString() };
    }

    if (!env.discord.clientId || !env.discord.clientSecret) return reply.code(400).send({ error: { code: "NOT_CONFIGURED", message: "Discord OAuth is not configured on the server (DISCORD_CLIENT_ID/DISCORD_CLIENT_SECRET)." } });
    const u = new URL("https://discord.com/api/oauth2/authorize");
    u.searchParams.set("client_id", env.discord.clientId);
    u.searchParams.set("redirect_uri", oauthRedirectUri("discord"));
    u.searchParams.set("response_type", "code");
    u.searchParams.set("scope", "identify email");
    u.searchParams.set("state", state);
    u.searchParams.set("prompt", "consent");
    return { url: u.toString() };
  });

  async function fetchOAuthProfile(provider: "google" | "discord", code: string): Promise<OAuthProfile> {
    if (provider === "google") {
      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: env.google.clientId,
          client_secret: env.google.clientSecret,
          redirect_uri: oauthRedirectUri("google"),
          grant_type: "authorization_code",
        }),
      });
      const tokenJson = await tokenRes.json().catch(() => ({} as any));
      if (!tokenRes.ok) throw new Error((tokenJson as any)?.error_description || (tokenJson as any)?.error || "Google token exchange failed");
      const accessToken = (tokenJson as any).access_token;
      const userRes = await fetch("https://openidconnect.googleapis.com/v1/userinfo", { headers: { Authorization: `Bearer ${accessToken}` } });
      const profile = await userRes.json().catch(() => ({} as any));
      if (!userRes.ok || !profile?.sub || !profile?.email) throw new Error("Google profile fetch failed");
      return { provider: "google", providerAccountId: String(profile.sub), email: String(profile.email), emailVerified: profile.email_verified === true || profile.email_verified === "true", username: profile.name || profile.given_name || undefined, profileImage: profile.picture || null, accessToken };
    }

    const tokenRes = await fetch("https://discord.com/api/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: env.discord.clientId,
        client_secret: env.discord.clientSecret,
        redirect_uri: oauthRedirectUri("discord"),
        grant_type: "authorization_code",
      }),
    });
    const tokenJson = await tokenRes.json().catch(() => ({} as any));
    if (!tokenRes.ok) throw new Error((tokenJson as any)?.error_description || (tokenJson as any)?.error || "Discord token exchange failed");
    const accessToken = (tokenJson as any).access_token;
    const userRes = await fetch("https://discord.com/api/users/@me", { headers: { Authorization: `Bearer ${accessToken}` } });
    const profile = await userRes.json().catch(() => ({} as any));
    if (!userRes.ok || !profile?.id || !profile?.email) throw new Error("Discord profile fetch failed (email scope required)");
    const avatar = profile.avatar ? `https://cdn.discordapp.com/avatars/${profile.id}/${profile.avatar}.png` : null;
    return { provider: "discord", providerAccountId: String(profile.id), email: String(profile.email), emailVerified: profile.verified === true, username: profile.global_name || profile.username || undefined, profileImage: avatar, accessToken };
  }

  // Desktop sign-ins get a short-lived code instead of the token, so the token never reaches browser history.
  type OAuthOutcome = { token: string } | { link: { token: string; email: string; provider: string } };
  const desktopCodes = new Map<string, { outcome: OAuthOutcome; expires: number }>();
  app.post("/api/v1/auth/oauth/exchange", async (req, reply) => {
    const code = String((req.body as any)?.code || "");
    const entry = desktopCodes.get(code);
    desktopCodes.delete(code);
    if (!entry || entry.expires < Date.now()) return reply.code(400).send({ error: { code: "INVALID_CODE", message: "This sign-in expired. Try again." } });
    return entry.outcome;
  });

  // Sign-ins whose email already has a password account, waiting for that password.
  const pendingLinks = new Map<string, { profile: OAuthProfile; userId: string; tries: number; expires: number }>();
  const LINK_TTL_MS = 10 * 60 * 1000;
  const MAX_LINK_TRIES = 5;
  app.post("/api/v1/auth/oauth/link", async (req, reply) => {
    const body = z.object({ linkToken: z.string().min(1).max(200), password: z.string().min(1).max(200) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "Enter your password." } });
    const { linkToken, password } = body.data;
    const pending = pendingLinks.get(linkToken);
    if (!pending || pending.expires < Date.now() || pending.tries >= MAX_LINK_TRIES) {
      pendingLinks.delete(linkToken);
      return reply.code(410).send({ error: { code: "LINK_EXPIRED", message: "This link request expired. Go back and sign in again." } });
    }
    pending.tries += 1; // counted before the check, so parallel guesses can't slip past the limit
    const result = await linkOAuthAccount(pending.profile, pending.userId, password);
    if (!result) return reply.code(401).send({ error: { code: "WRONG_PASSWORD", message: "That password isn't right. Try again." } });
    pendingLinks.delete(linkToken);
    return result;
  });

  app.get("/api/v1/auth/oauth/:provider/callback", async (req, reply) => {
    const { provider } = req.params as { provider: string };
    const { code, state, error } = req.query as any;
    if (provider !== "google" && provider !== "discord") return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "Unsupported provider" } });
    const st = typeof state === "string" ? oauthStates.get(state) : null;
    if (st) oauthStates.delete(String(state));
    const redirectTo = st?.redirectTo || env.appWebUrl || "https://open.vira.wtf";
    const desktop = DESKTOP_REDIRECT.test(redirectTo);
    const fail = (message: string) =>
      reply.redirect(`${redirectTo}${desktop ? "?error=" : "/?oauth_error="}${encodeURIComponent(message)}`);
    if (error) return fail(String(error));
    if (!code || !st || st.provider !== provider) return fail("Invalid OAuth state");
    try {
      const profile = await fetchOAuthProfile(provider, String(code));
      const result = await signInOAuth(profile);
      if (result.status === "signed_in" && !result.verified && !st.verify) {
        await logoutByToken(result.token);
        return fail(mustVerify(profile.email));
      }
      const now = Date.now();
      let outcome: OAuthOutcome;
      if (result.status === "link_required") {
        for (const [k, v] of pendingLinks) if (v.expires < now) pendingLinks.delete(k);
        const linkToken = crypto.randomBytes(32).toString("hex");
        pendingLinks.set(linkToken, { profile, userId: result.userId, tries: 0, expires: now + LINK_TTL_MS });
        outcome = { link: { token: linkToken, email: result.email, provider } };
      } else {
        outcome = { token: result.token };
      }
      if (desktop) {
        for (const [k, v] of desktopCodes) if (v.expires < now) desktopCodes.delete(k);
        const oneTime = crypto.randomBytes(32).toString("hex");
        desktopCodes.set(oneTime, { outcome, expires: now + 2 * 60 * 1000 });
        return reply.redirect(`${redirectTo}?code=${oneTime}`);
      }
      // Pass token via URL fragment (not sent to servers). Frontend will read and store it.
      const frag = new URLSearchParams(
        "link" in outcome
          ? { oauth_link: outcome.link.token, oauth_email: outcome.link.email, oauth_provider: provider }
          : { oauth_token: outcome.token, oauth_provider: provider },
      ).toString();
      return reply.redirect(`${redirectTo}/#${frag}`);
    } catch (err: any) {
      return fail(err?.message || "OAuth failed");
    }
  });
  // OAuth config status (real OAuth flow requires provider credentials/callback setup)
  app.get("/api/v1/auth/providers", async () => {
    return {
      google: { configured: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) },
      discord: { configured: Boolean(process.env.DISCORD_CLIENT_ID && process.env.DISCORD_CLIENT_SECRET) },
      emailPassword: { enabled: true },
    };
  });

  // Health / system
  app.get("/api/v1/health", async () => {
    const [db, cache, providers, lavalinkHealth] = await Promise.all([
      dbHealth(),
      cacheStatus(),
      providersStatus(),
      lavalink.health(),
    ]);
    return {
      status: db.ok ? "ok" : "degraded",
      app: "Vira Music API",
      version: "1.0.0",
      config: publicConfig(),
      services: { database: db, cache, lavalink: lavalinkHealth, ytDlp: ytDlpStatus() },
      providers,
      time: new Date().toISOString(),
    };
  });

  app.get("/api/v1/providers", async () => ({ items: (await providersStatus()).map(p => ({ id: p.id, name: p.name })) }));
  app.get("/api/v1/providers/status", async () => ({ items: await providersStatus() }));

  // Search
  app.get("/api/v1/search", async (req, reply) => {
    const parsed = qSchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: parsed.error.message } });
    const { q, limit, offset } = parsed.data;
    const providerIds = parseProviders(parsed.data);
    const [tracks, artists, albums] = await Promise.all([
      searchTracks(q, limit, offset, providerIds),
      providerIds && !providerIds.includes("musicbrainz") && !providerIds.includes("jamendo") ? Promise.resolve([]) : searchArtists(q, Math.min(limit, 10), 0),
      providerIds && !providerIds.includes("musicbrainz") && !providerIds.includes("jamendo") ? Promise.resolve([]) : searchAlbums(q, Math.min(limit, 10), 0),
    ]);
    return { query: q, tracks: { items: tracks, limit, offset }, artists: { items: artists }, albums: { items: albums } };
  });

  app.get("/api/v1/search/tracks", async (req, reply) => {
    const parsed = qSchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: parsed.error.message } });
    const providerIds = parseProviders(parsed.data);
    const items = await searchTracks(parsed.data.q, parsed.data.limit, parsed.data.offset, providerIds);
    return { items, query: parsed.data.q, limit: parsed.data.limit, offset: parsed.data.offset, provider: providerIds?.join(",") || "all" };
  });

  app.get("/api/v1/search/artists", async (req, reply) => {
    const parsed = qSchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: parsed.error.message } });
    const items = await searchArtists(parsed.data.q, parsed.data.limit, parsed.data.offset);
    return { items, query: parsed.data.q, limit: parsed.data.limit, offset: parsed.data.offset };
  });

  app.get("/api/v1/search/albums", async (req, reply) => {
    const parsed = qSchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: parsed.error.message } });
    const items = await searchAlbums(parsed.data.q, parsed.data.limit, parsed.data.offset);
    return { items, query: parsed.data.q, limit: parsed.data.limit, offset: parsed.data.offset };
  });

  // Tracks
  app.get("/api/v1/tracks/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const track = await getTrackById(id);
    if (!track) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Track not found" } });
    return { item: track };
  });

  app.get("/api/v1/tracks/:id/playback", async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = await resolvePlayback({ trackId: id });
    if (!result.playable) return reply.code(404).send({ error: { code: "NOT_PLAYABLE", message: result.reason || "No playable source" }, result });
    return result;
  });

  // Songs like the one described. Works for any track, including ones the API has no record of.
  const similarSchema = z.object({
    id: z.string().max(300).optional(),
    sourceUrl: z.string().max(2000).optional(),
    title: z.string().max(300).optional(),
    artist: z.string().max(300).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
  });
  app.get("/api/v1/similar", async (req, reply) => {
    const parsed = similarSchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: parsed.error.message } });
    const { limit, ...seed } = parsed.data;
    return { items: await getSimilarTracks(seed, limit) };
  });

  // YouTube links only play from the address that asked for them. On the user's own PC that's fine;
  // from a server, the sound has to pass through here.
  const servedLocally = (req: FastifyRequest) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.host);
  // A different address after a failure, so the player loads it again.
  const onlyOnce = (req: FastifyRequest) => ((req.query as any)?.fresh === "1" ? `?again=${Date.now()}` : "");

  // Music videos
  const videoSchema = z.object({
    id: z.string().max(300).optional(),
    sourceUrl: z.string().max(2000).optional(),
    title: z.string().min(1).max(300),
    artist: z.string().min(1).max(300),
    duration: z.coerce.number().min(0).optional(),
  });
  app.get("/api/v1/video", async (req, reply) => {
    const parsed = videoSchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: parsed.error.message } });
    return { video: await findMusicVideo(parsed.data) };
  });
  const VIDEO_ID = /^[\w-]{11}$/;
  app.get("/api/v1/video/:videoId/stream", async (req, reply) => {
    const { videoId } = req.params as { videoId: string };
    if (!VIDEO_ID.test(videoId)) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "Invalid video id" } });
    const streams = await getVideoStreams(videoId, (req.query as any)?.fresh === "1");
    if (!streams) return reply.code(404).send({ error: { code: "NOT_PLAYABLE", message: "This video can't be played" } });
    return { audioUrl: servedLocally(req) ? streams.audioUrl : `/api/v1/video/${videoId}/sound${onlyOnce(req)}` };
  });
  const sendMedia = async (req: FastifyRequest, reply: FastifyReply, link: (videoId: string, fresh: boolean) => Promise<string | null | undefined>) => {
    const { videoId } = req.params as { videoId: string };
    if (!VIDEO_ID.test(videoId)) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "Invalid video id" } });
    const gone = new AbortController();
    reply.raw.once("close", () => gone.abort());
    const media = await openMedia((fresh) => link(videoId, fresh), req.headers.range, gone.signal);
    if (!media) return reply.code(404).send({ error: { code: "NOT_PLAYABLE", message: "This can't be played" } });
    const { size, type, start, end, partial, body } = media;
    if (!body) return reply.code(416).header("Content-Range", `bytes */${size}`).send();
    if (partial) reply.code(206).header("Content-Range", `bytes ${start}-${end}/${size}`);
    return reply
      .header("Accept-Ranges", "bytes")
      .header("Content-Length", end - start + 1)
      .header("Cross-Origin-Resource-Policy", "cross-origin")
      .type(type)
      .send(Readable.from(body, { objectMode: false, highWaterMark: 1 }));
  };
  const songLink = async (id: string, fresh: boolean) => (await resolvePlayback({ sourceUrl: `https://www.youtube.com/watch?v=${id}` }, fresh)).url;
  app.get("/api/v1/video/:videoId/picture", (req, reply) => sendMedia(req, reply, async (id, fresh) => (await getVideoStreams(id, fresh))?.videoUrl));
  app.get("/api/v1/video/:videoId/sound", (req, reply) => sendMedia(req, reply, async (id, fresh) => (await getVideoStreams(id, fresh))?.audioUrl));
  app.get("/api/v1/audio/:videoId", (req, reply) => sendMedia(req, reply, songLink));

  // App updates. The app only installs files signed with Vira's key, so this just has to hand them over.
  app.get("/api/v1/updates/:target/:arch/:version", async (req, reply) => {
    const { target, arch, version } = req.params as { target: string; arch: string; version: string };
    const release = target === "windows" && arch === "x86_64" ? await latestRelease() : null;
    if (!release || !isNewer(release.version, version)) return reply.code(204).send();
    return {
      version: release.version,
      notes: release.notes,
      pub_date: release.date,
      signature: release.signature,
      url: `${req.protocol}://${req.host}/api/v1/updates/download/${release.file}`,
    };
  });
  app.get("/api/v1/updates/latest", async (_req, reply) => {
    const release = await latestRelease();
    if (!release) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Nothing is published yet" } });
    return { version: release.version, notes: release.notes, date: release.date, url: `/api/v1/updates/download/${release.file}` };
  });
  app.get("/api/v1/updates/download/:file", async (req, reply) => {
    const { file } = req.params as { file: string };
    const opened = await openRelease(file);
    if (!opened) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "File not found" } });
    return reply
      .header("Content-Length", opened.size)
      .header("Content-Disposition", `attachment; filename="${file}"`)
      .type("application/octet-stream")
      .send(opened.stream);
  });

  // What share links open. No sign-in needed.
  app.get("/api/v1/share/tracks/:videoId", async (req, reply) => {
    const { videoId } = req.params as { videoId: string };
    // Monochrome songs are shared as "mc." and their id, with ":" written as ".".
    if (/^mc\.[\w.-]{8,80}$/.test(videoId)) {
      const item = await monochromeProvider.getTrack!(`monochrome:${videoId.slice(3).replace(/\./g, ":")}`).catch(() => null);
      if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Song not found" } });
      return { item };
    }
    if (!VIDEO_ID.test(videoId)) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "Invalid track id" } });
    const { item } = await cached(`share:song:${videoId}`, { ttl: 86400, keep: (v) => v.item !== null }, async () => {
      const loaded = await lavalink.loadTracks(`https://www.youtube.com/watch?v=${videoId}`).catch(() => null);
      if (loaded?.loadType !== "track") return { item: null };
      const track = mapLavalinkTrack(loaded.data, 0);
      return { item: { ...track, artist: { ...track.artist, name: track.artist.name.replace(/ - Topic$/, "") } } };
    });
    if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Song not found" } });
    return { item };
  });
  app.get("/api/v1/share/playlists/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const pl = await prisma.playlist.findUnique({
      where: { id },
      select: {
        id: true, name: true, description: true, artwork: true, isPublic: true,
        user: { select: { username: true } },
        items: {
          orderBy: { position: "asc" },
          select: { id: true, title: true, artistName: true, albumTitle: true, artwork: true, duration: true, provider: true, providerId: true, sourceUrl: true },
        },
      },
    });
    // The same answer for private and missing, so ids can't be probed.
    if (!pl?.isPublic) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "This playlist isn't shared" } });
    const { user, isPublic: _isPublic, ...rest } = pl;
    // Files on the owner's PC can't be played by anyone else.
    const items = pl.items.filter((t) => !t.providerId?.startsWith("local"));
    return { playlist: { ...rest, items }, owner: user.username };
  });

  app.get("/api/v1/tracks/:id/related", async (req, reply) => {
    const { id } = req.params as { id: string };
    const track = await getTrackById(id);
    if (!track) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Track not found" } });
    const items = await searchTracks(`${track.artist.name} ${track.title}`, 10, 0);
    return { items: items.filter((t) => t.id !== track.id).slice(0, 10) };
  });

  // Artists
  registerArtistCatalog(app);
  registerListenRoutes(app, requireUser);
  await registerGitHubWebhook(app);
  app.get("/api/v1/artists/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const provider = getProvider(id.split(":")[0]);
    const item = await provider?.getArtist?.(id);
    if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Artist not found" } });
    return { item };
  });
  app.get("/api/v1/artists/:id/tracks", async (req, reply) => {
    const { id } = req.params as { id: string };
    const provider = getProvider(id.split(":")[0]);
    const items = await provider?.getArtistTracks?.(id, 50, 0) ?? [];
    return { items };
  });
  app.get("/api/v1/artists/:id/albums", async (req, reply) => {
    const { id } = req.params as { id: string };
    const provider = getProvider(id.split(":")[0]);
    const items = await provider?.getArtistAlbums?.(id, 50, 0) ?? [];
    return { items };
  });

  // Albums
  app.get("/api/v1/albums/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const provider = getProvider(id.split(":")[0]);
    const item = await provider?.getAlbum?.(id);
    if (!item) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Album not found" } });
    return { item };
  });
  app.get("/api/v1/albums/:id/tracks", async (req, reply) => {
    const { id } = req.params as { id: string };
    const provider = getProvider(id.split(":")[0]);
    const items = await provider?.getAlbumTracks?.(id, 100, 0) ?? [];
    return { items };
  });

  // Playback resolve
  // Playing music gets its own allowance, so history, device sync and artist photos can't use it up.
  app.get("/api/v1/resolve/:query", { config: { rateLimit: { max: 150, timeWindow: "1 minute" } } }, async (req, reply) => {
    const { query } = req.params as { query: string };
    const q = req.query as any;
    const quality = q?.quality === "lossless" ? "lossless" : q?.quality === "high" ? "high" : "auto";
    const result = await resolvePlayback({
      query: decodeURIComponent(query),
      sourceUrl: typeof q?.sourceUrl === "string" ? q.sourceUrl : undefined,
      provider: typeof q?.provider === "string" ? q.provider : undefined,
      trackId: typeof q?.trackId === "string" ? q.trackId : undefined,
      quality,
      cleanOnly: q?.clean === "1",
      // The desktop apps can. Websites can't, and say where they are.
      playsVideos: !req.headers.origin || /^(tauri|https?):\/\/(tauri\.)?localhost(:\d+)?$/.test(req.headers.origin),
    }, q?.fresh === "1");
    if (result.url && /\.googlevideo\.com\//.test(result.url) && !servedLocally(req)) {
      const id = [q?.sourceUrl, result.lavalink?.info?.uri].map((u) => (u ? extractVideoId(String(u)) : null)).find((v) => v && VIDEO_ID.test(v));
      if (id) return { ...result, url: `/api/v1/audio/${id}${onlyOnce(req)}` };
    }
    return result;
  });

  // Player controls (Lavalink) - require guildId and voice context where needed
  const playerBody = z.object({
    guildId: z.string().min(1),
    voiceChannelId: z.string().optional(),
    track: z.string().optional(), // encoded lavalink track or query or trackId
    query: z.string().optional(),
    trackId: z.string().optional(),
    position: z.number().int().min(0).optional(),
    volume: z.number().int().min(0).max(1000).optional(),
    pause: z.boolean().optional(),
  });

  app.post("/api/v1/player/play", async (req, reply) => {
    const body = playerBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const { guildId, voiceChannelId, track, query, trackId } = body.data;
    logger.info({ stage: "player.play.request", guildId, hasTrack: Boolean(track), hasQuery: Boolean(query), hasTrackId: Boolean(trackId), hasVoiceChannel: Boolean(voiceChannelId) }, "Player play requested");
    if (!lavalink.isReady) {
      return reply.code(503).send({ error: { code: "LAVALINK_NOT_READY", message: "Lavalink session not ready" } });
    }
    let encoded = track;
    let resolved: any = null;
    if (!encoded) {
      resolved = await resolvePlayback({ trackId, query });
      encoded = resolved?.lavalink?.track || undefined;
      // If resolved to direct URL (Jamendo), we can ask Lavalink to play the URL directly
      if (!encoded && resolved?.url) encoded = resolved.url;
    }
    if (!encoded) {
      logger.warn({ stage: "player.play.not_playable", guildId, reason: resolved?.reason || null }, "Player play: no playable source resolved");
      return reply.code(404).send({ error: { code: "NOT_PLAYABLE", message: "No playable source resolved" }, resolved });
    }

    const update: any = { track: { encoded } };
    // NOTE: Lavalink voice playback requires a prior voice state update (voice endpoint/sessionId/token) from Discord gateway.
    // This desktop app does not provide Discord voice state; this endpoint is for bot/voice integrations.
    if (voiceChannelId) update.voice = { channelId: voiceChannelId };
    if (typeof body.data.volume === "number") update.volume = body.data.volume;
    try {
      const player = await lavalink.updatePlayer(guildId, update);
      logger.info({ stage: "player.play.ok", guildId, playing: player?.playing ?? null, track: player?.track?.info?.title ?? null }, "Player play dispatched to Lavalink");
      return { ok: true, player, resolved };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.error({ stage: "player.play.error", guildId, message }, "Player play failed");
      return reply.code(502).send({ error: { code: "LAVALINK_PLAYER_ERROR", message }, resolved });
    }
  });

  app.post("/api/v1/player/pause", async (req, reply) => {
    const body = playerBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const player = await lavalink.updatePlayer(body.data.guildId, { paused: true });
    return { ok: true, player };
  });

  app.post("/api/v1/player/resume", async (req, reply) => {
    const body = playerBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const player = await lavalink.updatePlayer(body.data.guildId, { paused: false });
    return { ok: true, player };
  });

  app.post("/api/v1/player/stop", async (req, reply) => {
    const body = playerBody.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const player = await lavalink.updatePlayer(body.data.guildId, { track: { encoded: null } });
    return { ok: true, player };
  });

  app.post("/api/v1/player/seek", async (req, reply) => {
    const body = playerBody.safeParse(req.body);
    if (!body.success || typeof body.data.position !== "number") return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "guildId and position are required" } });
    const player = await lavalink.updatePlayer(body.data.guildId, { position: body.data.position });
    return { ok: true, player };
  });

  app.post("/api/v1/player/volume", async (req, reply) => {
    const body = playerBody.safeParse(req.body);
    if (!body.success || typeof body.data.volume !== "number") return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "guildId and volume are required" } });
    const player = await lavalink.updatePlayer(body.data.guildId, { volume: body.data.volume });
    return { ok: true, player };
  });

  app.get("/api/v1/player/:guildId", async (req, reply) => {
    const { guildId } = req.params as { guildId: string };
    try {
      const player = await lavalink.getPlayer(guildId);
      return { item: player };
    } catch (err) {
      return reply.code(503).send({ error: { code: "LAVALINK_UNAVAILABLE", message: err instanceof Error ? err.message : "Lavalink unavailable" } });
    }
  });

  // Library favorites (auth required)
  app.get("/api/v1/library/favorites", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const type = typeof (req.query as any)?.type === "string" ? String((req.query as any).type) : undefined;
    const items = await prisma.userFavorite.findMany({
      where: { userId: r.user!.id, ...(type ? { type } : {}) },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    return { items };
  });

  app.post("/api/v1/library/favorites", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const body = z.object({
      type: z.enum(["track", "artist", "album"]),
      provider: z.string().optional().nullable(),
      providerId: z.string().optional().nullable(),
      title: z.string().min(1),
      artistName: z.string().optional().nullable(),
      albumTitle: z.string().optional().nullable(),
      artwork: z.string().optional().nullable(),
      sourceUrl: z.string().optional().nullable(),
      metadata: z.any().optional(),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const data = body.data;
    const item = await prisma.userFavorite.upsert({
      where: { userId_type_provider_providerId: { userId: r.user!.id, type: data.type, provider: data.provider ?? "", providerId: data.providerId ?? data.title } },
      update: { title: data.title, artistName: data.artistName ?? null, albumTitle: data.albumTitle ?? null, artwork: data.artwork ?? null, sourceUrl: data.sourceUrl ?? null, metadata: data.metadata ?? undefined },
      create: { userId: r.user!.id, type: data.type, provider: data.provider ?? "", providerId: data.providerId ?? data.title, title: data.title, artistName: data.artistName ?? null, albumTitle: data.albumTitle ?? null, artwork: data.artwork ?? null, sourceUrl: data.sourceUrl ?? null, metadata: data.metadata ?? undefined },
    });
    return { item };
  });

  app.delete("/api/v1/library/favorites/:id", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id } = req.params as { id: string };
    await prisma.userFavorite.deleteMany({ where: { id, userId: r.user!.id } });
    return { ok: true };
  });

  // Listening history (auth required)
  app.get("/api/v1/history", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const limit = Math.min(Math.max(parseInt((req.query as any)?.limit || "50", 10) || 50, 1), 200);
    const items = await prisma.listeningHistory.findMany({
      where: { userId: r.user!.id },
      orderBy: { playedAt: "desc" },
      take: limit,
    });
    return { items };
  });

  app.post("/api/v1/history", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const body = z.object({
      provider: z.string().optional().nullable(),
      providerId: z.string().optional().nullable(),
      title: z.string().min(1),
      artistName: z.string().min(1),
      albumTitle: z.string().optional().nullable(),
      artwork: z.string().optional().nullable(),
      duration: z.number().int().min(0).optional().default(0),
      completionPercent: z.number().min(0).max(100).optional().default(0),
      playDurationSeconds: z.number().int().min(0).optional().default(0),
      skipped: z.boolean().optional().default(false),
      sourceUrl: z.string().optional().nullable(),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const data = body.data;
    // Deduplicate: if same user/track played within last 60s, update instead of inserting.
    const recent = await prisma.listeningHistory.findFirst({
      where: { userId: r.user!.id, title: data.title, artistName: data.artistName, playedAt: { gt: new Date(Date.now() - 60_000) } },
      orderBy: { playedAt: "desc" },
    });
    if (recent) {
      const item = await prisma.listeningHistory.update({
        where: { id: recent.id },
        data: { completionPercent: Math.max(recent.completionPercent, data.completionPercent), playDurationSeconds: Math.max(recent.playDurationSeconds, data.playDurationSeconds), skipped: recent.skipped || data.skipped },
      });
      return { item, deduped: true };
    }
    const item = await prisma.listeningHistory.create({
      data: {
        userId: r.user!.id,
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
        metadata: data.sourceUrl ? { sourceUrl: data.sourceUrl } : undefined,
      },
    });
    return reply.code(201).send({ item, deduped: false });
  });

  app.delete("/api/v1/history", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    await prisma.listeningHistory.deleteMany({ where: { userId: r.user!.id } });
    // Mixes are made from the history, so they go with it.
    await prisma.dailyMix.deleteMany({ where: { userId: r.user!.id } });
    return { ok: true };
  });

  // My Mixes, the same on every device: today's mixes, and the artists to make any missing ones from.
  app.get("/api/v1/me/mixes", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const [mixes, seeds] = await Promise.all([getMixes(r.user!.id), getMixSeeds(r.user!.id)]);
    return { mixes, seeds };
  });
  app.put("/api/v1/me/mixes", { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } }, async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const body = mixesSchema.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "Those mixes can't be saved" } });
    return { mixes: await saveMixes(r.user!.id, body.data.mixes) };
  });

  // Playlists (auth required)
  app.get("/api/v1/me/playlists", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    // ?full=1 returns every playlist with its songs, which saves the app one request per playlist.
    const full = (req.query as any)?.full === "1";
    const items = { orderBy: { position: "asc" as const }, ...(full ? {} : { take: 1 }) };
    const [owned, collab] = await Promise.all([
      prisma.playlist.findMany({
        where: { userId: r.user!.id },
        orderBy: { updatedAt: "desc" },
        include: { _count: { select: { items: true } }, items, user: { select: { id: true, username: true, profileImage: true } } },
      }),
      prisma.playlistCollaborator.findMany({
        where: { userId: r.user!.id },
        include: { playlist: { include: { _count: { select: { items: true } }, items, user: { select: { id: true, username: true, profileImage: true } } } } },
        orderBy: { createdAt: "desc" },
      }),
    ]);
    const map = new Map<string, any>();
    for (const p of owned) map.set(p.id, { ...p, role: "owner" });
    for (const c of collab) if (c.playlist) map.set(c.playlist.id, { ...c.playlist, role: "editor" });
    const playlists = Array.from(map.values()).sort((a,b) => +new Date(b.updatedAt) - +new Date(a.updatedAt));
    return {
      items: playlists.map((p) => ({
        ...(full ? { items: p.items } : {}),
        id: p.id,
        name: p.name,
        description: p.description,
        // Do not auto-assign artwork from tracks; only explicit playlist artwork.
        artwork: p.artwork || null,
        isPublic: p.isPublic,
        trackCount: p._count.items,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        role: p.role,
        owner: p.user ? { id: p.user.id, username: p.user.username, profileImage: p.user.profileImage } : null,
      })),
    };
  });

  app.get("/api/v1/me/playlists/:id", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id } = req.params as { id: string };
    const access = await getPlaylistRole(id, r.user!.id);
    if (!access.playlist || (access.role !== "owner" && access.role !== "editor")) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Playlist not found" } });
    const pl = await prisma.playlist.findUnique({
      where: { id },
      include: {
        items: { orderBy: { position: "asc" } },
        user: { select: { id: true, username: true, profileImage: true } },
        collaborators: { include: { user: { select: { id: true, username: true, profileImage: true } } } },
      },
    });
    if (!pl) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Playlist not found" } });
    return { playlist: pl, role: access.role };
  });

  app.post("/api/v1/me/playlists", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const body = z.object({
      name: z.string().min(1).max(120),
      description: z.string().max(500).optional().nullable(),
      artwork: z.string().optional().nullable(),
      isPublic: z.boolean().optional().default(false),
      source: z.string().optional().nullable(),
      sourcePlaylistId: z.string().optional().nullable(),
      tracks: z.array(z.object({
        title: z.string().min(1),
        artistName: z.string().min(1).default("Unknown Artist"),
        albumTitle: z.string().optional().nullable(),
        artwork: z.string().optional().nullable(),
        duration: z.number().int().min(0).optional().default(0),
        provider: z.string().optional().nullable(),
        providerId: z.string().optional().nullable(),
        sourceUrl: z.string().optional().nullable(),
        metadata: z.any().optional(),
      })).optional().default([]),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const data = body.data;

    // If importing the same source playlist again, update it instead of duplicating.
    let existing: { id: string } | null = null;
    if (data.source && data.sourcePlaylistId) {
      existing = await prisma.playlist.findFirst({
        where: { userId: r.user!.id, description: { contains: `[source:${data.source}:${data.sourcePlaylistId}]` } },
        select: { id: true },
      });
    }

    const desc = data.description ?? null;
    const taggedDesc = (data.source && data.sourcePlaylistId)
      ? [desc, `[source:${data.source}:${data.sourcePlaylistId}]`].filter(Boolean).join(" ")
      : desc;

    const playlist = existing
      ? await prisma.playlist.update({
          where: { id: existing.id },
          data: {
            name: data.name,
            description: taggedDesc,
            artwork: data.artwork ?? null,
            isPublic: data.isPublic,
            items: {
              deleteMany: {},
              create: data.tracks.map((t, i) => ({
                position: i,
                title: t.title,
                artistName: t.artistName,
                albumTitle: t.albumTitle ?? null,
                artwork: t.artwork ?? null,
                duration: t.duration ?? 0,
                provider: t.provider ?? null,
                providerId: t.providerId ?? null,
                sourceUrl: t.sourceUrl ?? null,
                metadata: t.metadata ?? undefined,
              })),
            },
          },
          include: { items: { orderBy: { position: "asc" } } },
        })
      : await prisma.playlist.create({
          data: {
            userId: r.user!.id,
            name: data.name,
            description: taggedDesc,
            artwork: data.artwork ?? null,
            isPublic: data.isPublic,
            items: {
              create: data.tracks.map((t, i) => ({
                position: i,
                title: t.title,
                artistName: t.artistName,
                albumTitle: t.albumTitle ?? null,
                artwork: t.artwork ?? null,
                duration: t.duration ?? 0,
                provider: t.provider ?? null,
                providerId: t.providerId ?? null,
                sourceUrl: t.sourceUrl ?? null,
                metadata: t.metadata ?? undefined,
              })),
            },
          },
          include: { items: { orderBy: { position: "asc" } } },
        });

    return reply.code(existing ? 200 : 201).send({ playlist });
  });

  app.delete("/api/v1/me/playlists/:id", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id } = req.params as { id: string };
    await prisma.playlist.deleteMany({ where: { id, userId: r.user!.id } });
    return { ok: true };
  });



  async function getPlaylistRole(playlistId: string, userId: string) {
    const pl = await prisma.playlist.findUnique({ where: { id: playlistId }, select: { id: true, userId: true, isPublic: true } });
    if (!pl) return { playlist: null, role: null as null | "owner" | "editor" | "viewer" };
    if (pl.userId === userId) return { playlist: pl, role: "owner" as const };
    const collab = await prisma.playlistCollaborator.findUnique({ where: { playlistId_userId: { playlistId, userId } }, select: { id: true } });
    if (collab) return { playlist: pl, role: "editor" as const };
    if (pl.isPublic) return { playlist: pl, role: "viewer" as const };
    return { playlist: pl, role: null as null | "owner" | "editor" | "viewer" };
  }
  async function canEditPlaylist(playlistId: string, userId: string) {
    const r = await getPlaylistRole(playlistId, userId);
    return { ...r, canEdit: r.role === "owner" || r.role === "editor" };
  }
  async function logPlaylistActivity(playlistId: string, actorId: string | null, action: string, details?: any) {
    await prisma.playlistActivity.create({ data: { playlistId, actorId, action, details: details ?? undefined } }).catch(() => {});
  }

  // User search for invites
  app.get("/api/v1/users/search", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const q = String((req.query as any)?.q || "").trim();
    if (!q) return { items: [] };
    const users = await prisma.user.findMany({
      where: { OR: [{ username: { contains: q, mode: "insensitive" } }, { email: { contains: q, mode: "insensitive" } }], NOT: { id: r.user!.id } },
      select: { id: true, username: true, profileImage: true },
      take: 10,
    });
    return { items: users };
  });

  // Update playlist (owner only)
  app.put("/api/v1/me/playlists/:id", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id } = req.params as { id: string };
    const pl = await prisma.playlist.findUnique({ where: { id } });
    if (!pl) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Playlist not found" } });
    if (pl.userId !== r.user!.id) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Only the owner can edit this playlist" } });
    const body = z.object({
      name: z.string().min(1).max(120).optional(),
      description: z.string().max(1000).optional().nullable(),
      artwork: z.string().max(2_000_000).optional().nullable(), // data URL or URL
      isPublic: z.boolean().optional(),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const data = body.data;
    // No automatic artwork assignment; only explicit user-provided artwork is stored.
    const updated = await prisma.playlist.update({
      where: { id },
      data: {
        name: data.name ?? pl.name,
        description: data.description !== undefined ? data.description : pl.description,
        artwork: data.artwork !== undefined ? (data.artwork || null) : pl.artwork,
        isPublic: data.isPublic ?? pl.isPublic,
      },
      include: { items: { orderBy: { position: "asc" } }, collaborators: { include: { user: { select: { id: true, username: true, profileImage: true } } } } },
    });
    await logPlaylistActivity(id, r.user!.id, "playlist_updated", { name: updated.name, isPublic: updated.isPublic });
    return { playlist: updated };
  });

  // Add track to playlist (owner or collaborator)
  app.post("/api/v1/me/playlists/:id/tracks", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id } = req.params as { id: string };
    const access = await canEditPlaylist(id, r.user!.id);
    if (!access.playlist) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Playlist not found" } });
    if (!access.canEdit) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "No permission" } });
    const body = z.object({
      title: z.string().min(1),
      artistName: z.string().min(1).default("Unknown Artist"),
      albumTitle: z.string().optional().nullable(),
      artwork: z.string().optional().nullable(),
      duration: z.number().int().min(0).optional().default(0),
      provider: z.string().optional().nullable(),
      providerId: z.string().optional().nullable(),
      sourceUrl: z.string().optional().nullable(),
      metadata: z.any().optional(),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const data = body.data;
    // prevent duplicates by providerId+provider or title+artist
    const existing = await prisma.playlistTrack.findFirst({
      where: { playlistId: id, OR: [
        ...(data.provider && data.providerId ? [{ provider: data.provider, providerId: data.providerId }] : []),
        { title: data.title, artistName: data.artistName },
      ] },
    });
    if (existing) return { item: existing, duplicate: true };
    const last = await prisma.playlistTrack.findFirst({ where: { playlistId: id }, orderBy: { position: "desc" }, select: { position: true } });
    const item = await prisma.playlistTrack.create({
      data: { playlistId: id, position: (last?.position ?? -1) + 1, title: data.title, artistName: data.artistName, albumTitle: data.albumTitle ?? null, artwork: data.artwork ?? null, duration: data.duration ?? 0, provider: data.provider ?? null, providerId: data.providerId ?? null, sourceUrl: data.sourceUrl ?? null, metadata: { ...(data.metadata || {}), addedBy: r.user!.id } as any },
    });
    await prisma.playlist.update({ where: { id }, data: { updatedAt: new Date() } });
    await logPlaylistActivity(id, r.user!.id, "track_added", { title: data.title, artistName: data.artistName, trackId: item.id });
    return reply.code(201).send({ item, duplicate: false });
  });

  // Remove track (owner or collaborator)
  app.delete("/api/v1/me/playlists/:id/tracks/:trackId", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id, trackId } = req.params as { id: string; trackId: string };
    const access = await canEditPlaylist(id, r.user!.id);
    if (!access.playlist) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Playlist not found" } });
    if (!access.canEdit) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "No permission" } });
    const track = await prisma.playlistTrack.findFirst({ where: { id: trackId, playlistId: id } });
    if (!track) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Track not found" } });
    await prisma.playlistTrack.delete({ where: { id: trackId } });
    // recompact positions
    const remaining = await prisma.playlistTrack.findMany({ where: { playlistId: id }, orderBy: { position: "asc" }, select: { id: true } });
    await prisma.$transaction(remaining.map((t, i) => prisma.playlistTrack.update({ where: { id: t.id }, data: { position: i } })));
    await logPlaylistActivity(id, r.user!.id, "track_removed", { title: track.title, artistName: track.artistName, trackId });
    return { ok: true };
  });

  // Reorder tracks (owner or collaborator)
  app.put("/api/v1/me/playlists/:id/reorder", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id } = req.params as { id: string };
    const access = await canEditPlaylist(id, r.user!.id);
    if (!access.playlist) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Playlist not found" } });
    if (!access.canEdit) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "No permission" } });
    const body = z.object({ trackIds: z.array(z.string().min(1)).min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const tracks = await prisma.playlistTrack.findMany({ where: { playlistId: id }, select: { id: true } });
    const ids = new Set(tracks.map(t => t.id));
    if (body.data.trackIds.length !== tracks.length || body.data.trackIds.some(tid => !ids.has(tid))) {
      return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "trackIds must include every playlist track exactly once" } });
    }
    // two-phase to avoid unique(position) conflicts
    await prisma.$transaction([
      ...body.data.trackIds.map((tid, i) => prisma.playlistTrack.update({ where: { id: tid }, data: { position: -(i + 1) } })),
      ...body.data.trackIds.map((tid, i) => prisma.playlistTrack.update({ where: { id: tid }, data: { position: i } })),
    ]);
    await prisma.playlist.update({ where: { id }, data: { updatedAt: new Date() } });
    await logPlaylistActivity(id, r.user!.id, "tracks_reordered", { count: body.data.trackIds.length });
    return { ok: true };
  });

  // Playlist details (owner/collaborator/public viewer)
  app.get("/api/v1/playlists/:id", async (req, reply) => {
    const r = req as AuthedRequest; await optionalUser(r);
    const { id } = req.params as { id: string };
    const pl = await prisma.playlist.findUnique({
      where: { id },
      include: {
        user: { select: { id: true, username: true, profileImage: true } },
        items: { orderBy: { position: "asc" } },
        collaborators: { include: { user: { select: { id: true, username: true, profileImage: true } } } },
      },
    });
    if (!pl) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Playlist not found" } });
    const uid = r.user?.id;
    const isOwner = !!uid && uid === pl.userId;
    const isCollab = !!uid && pl.collaborators.some(c => c.userId === uid);
    if (!pl.isPublic && !isOwner && !isCollab) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "This playlist is private" } });
    return { playlist: pl, role: isOwner ? "owner" : isCollab ? "editor" : "viewer" };
  });

  // Collaborators / invites
  app.get("/api/v1/me/playlists/:id/collaborators", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id } = req.params as { id: string };
    const access = await getPlaylistRole(id, r.user!.id);
    if (!access.playlist) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Playlist not found" } });
    if (!access.role) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "No access" } });
    const [collaborators, invites] = await Promise.all([
      prisma.playlistCollaborator.findMany({ where: { playlistId: id }, include: { user: { select: { id: true, username: true, profileImage: true } } }, orderBy: { createdAt: "asc" } }),
      prisma.playlistInvite.findMany({ where: { playlistId: id, status: "pending" }, include: { invitedUser: { select: { id: true, username: true, profileImage: true } } }, orderBy: { createdAt: "desc" } }),
    ]);
    return { collaborators, invites };
  });

  app.post("/api/v1/me/playlists/:id/invites", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id } = req.params as { id: string };
    const pl = await prisma.playlist.findUnique({ where: { id } });
    if (!pl) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Playlist not found" } });
    if (pl.userId !== r.user!.id) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Only the owner can invite collaborators" } });
    const body = z.object({ username: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const target = await prisma.user.findFirst({ where: { username: { equals: body.data.username, mode: "insensitive" } }, select: { id: true, username: true, profileImage: true } });
    if (!target) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "User not found" } });
    if (target.id === r.user!.id) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "You already own this playlist" } });
    const existingCollab = await prisma.playlistCollaborator.findUnique({ where: { playlistId_userId: { playlistId: id, userId: target.id } } });
    if (existingCollab) return reply.code(409).send({ error: { code: "ALREADY_COLLABORATOR", message: "User is already a collaborator" } });
    const invite = await prisma.playlistInvite.upsert({
      where: { playlistId_invitedUserId: { playlistId: id, invitedUserId: target.id } },
      update: { status: "pending", invitedById: r.user!.id, respondedAt: null, createdAt: new Date() },
      create: { playlistId: id, invitedUserId: target.id, invitedById: r.user!.id, status: "pending" },
      include: { invitedUser: { select: { id: true, username: true, profileImage: true } } },
    });
    await logPlaylistActivity(id, r.user!.id, "invite_sent", { invitedUserId: target.id, username: target.username });
    return reply.code(201).send({ invite });
  });

  app.get("/api/v1/me/playlist-invites", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const items = await prisma.playlistInvite.findMany({
      where: { invitedUserId: r.user!.id, status: "pending" },
      include: { playlist: { select: { id: true, name: true, artwork: true, userId: true, user: { select: { username: true, profileImage: true } } } }, invitedBy: { select: { id: true, username: true, profileImage: true } } },
      orderBy: { createdAt: "desc" },
    });
    return { items };
  });

  app.post("/api/v1/me/playlist-invites/:id/accept", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id } = req.params as { id: string };
    const invite = await prisma.playlistInvite.findUnique({ where: { id } });
    if (!invite || invite.invitedUserId !== r.user!.id) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Invite not found" } });
    if (invite.status !== "pending") return reply.code(400).send({ error: { code: "INVALID_STATE", message: "Invite already handled" } });
    await prisma.$transaction([
      prisma.playlistInvite.update({ where: { id }, data: { status: "accepted", respondedAt: new Date() } }),
      prisma.playlistCollaborator.upsert({ where: { playlistId_userId: { playlistId: invite.playlistId, userId: r.user!.id } }, update: {}, create: { playlistId: invite.playlistId, userId: r.user!.id, role: "editor" } }),
    ]);
    await logPlaylistActivity(invite.playlistId, r.user!.id, "collaborator_joined", { userId: r.user!.id });
    return { ok: true };
  });

  app.post("/api/v1/me/playlist-invites/:id/decline", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id } = req.params as { id: string };
    const invite = await prisma.playlistInvite.findUnique({ where: { id } });
    if (!invite || invite.invitedUserId !== r.user!.id) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Invite not found" } });
    if (invite.status !== "pending") return reply.code(400).send({ error: { code: "INVALID_STATE", message: "Invite already handled" } });
    await prisma.playlistInvite.update({ where: { id }, data: { status: "declined", respondedAt: new Date() } });
    return { ok: true };
  });

  app.delete("/api/v1/me/playlists/:id/collaborators/:userId", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id, userId } = req.params as { id: string; userId: string };
    const pl = await prisma.playlist.findUnique({ where: { id } });
    if (!pl) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Playlist not found" } });
    if (pl.userId !== r.user!.id) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "Only the owner can remove collaborators" } });
    await prisma.playlistCollaborator.deleteMany({ where: { playlistId: id, userId } });
    await prisma.playlistInvite.updateMany({ where: { playlistId: id, invitedUserId: userId, status: "pending" }, data: { status: "declined", respondedAt: new Date() } });
    await logPlaylistActivity(id, r.user!.id, "collaborator_removed", { userId });
    return { ok: true };
  });

  app.post("/api/v1/me/playlists/:id/leave", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id } = req.params as { id: string };
    await prisma.playlistCollaborator.deleteMany({ where: { playlistId: id, userId: r.user!.id } });
    await logPlaylistActivity(id, r.user!.id, "collaborator_left", { userId: r.user!.id });
    return { ok: true };
  });

  app.get("/api/v1/me/playlists/:id/activity", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const { id } = req.params as { id: string };
    const access = await getPlaylistRole(id, r.user!.id);
    if (!access.playlist) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "Playlist not found" } });
    if (!access.role) return reply.code(403).send({ error: { code: "FORBIDDEN", message: "No access" } });
    const items = await prisma.playlistActivity.findMany({ where: { playlistId: id }, include: { actor: { select: { id: true, username: true, profileImage: true } } }, orderBy: { createdAt: "desc" }, take: 50 });
    return { items };
  });
  // Onboarding + settings (auth required)
  app.get("/api/v1/me/onboarding", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    let settings = await prisma.userSettings.findUnique({ where: { userId: r.user!.id } });
    if (!settings) {
      // Existing accounts (created before onboarding feature) should not be forced into onboarding.
      const user = await prisma.user.findUnique({ where: { id: r.user!.id }, select: { createdAt: true } });
      const [playlistCount, historyCount] = await Promise.all([
        prisma.playlist.count({ where: { userId: r.user!.id } }),
        prisma.listeningHistory.count({ where: { userId: r.user!.id } }),
      ]);
      const isExistingAccount = !!user && (Date.now() - new Date(user.createdAt).getTime() > 10 * 60 * 1000 || playlistCount > 0 || historyCount > 0);
      settings = await prisma.userSettings.create({
        data: {
          userId: r.user!.id,
          onboardingCompleted: isExistingAccount,
          onboardingCompletedAt: isExistingAccount ? new Date() : null,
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
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const body = z.object({
      onboardingCompleted: z.boolean().optional(),
      onboardingStep: z.number().int().min(0).max(20).optional(),
      musicPreferences: z.any().optional(),
      settings: z.object({
        theme: z.string().optional(),
        accent: z.string().optional(),
        autoplay: z.boolean().optional(),
        explicitFilter: z.boolean().optional(),
        preferredQuality: z.string().optional(),
        notificationsEnabled: z.boolean().optional(),
        volume: z.number().min(0).max(1).optional(),
      }).optional(),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const data = body.data;
    const existing = await prisma.userSettings.upsert({ where: { userId: r.user!.id }, update: {}, create: { userId: r.user!.id } });
    const updated = await prisma.userSettings.update({
      where: { userId: r.user!.id },
      data: {
        onboardingCompleted: data.onboardingCompleted ?? existing.onboardingCompleted,
        onboardingStep: data.onboardingStep ?? existing.onboardingStep,
        onboardingCompletedAt: data.onboardingCompleted === true ? (existing.onboardingCompletedAt ?? new Date()) : (data.onboardingCompleted === false ? null : existing.onboardingCompletedAt),
        musicPreferences: data.musicPreferences !== undefined ? data.musicPreferences : existing.musicPreferences as any,
        theme: data.settings?.theme ?? existing.theme,
        accent: data.settings?.accent ?? existing.accent,
        autoplay: data.settings?.autoplay ?? existing.autoplay,
        explicitFilter: data.settings?.explicitFilter ?? existing.explicitFilter,
        preferredQuality: data.settings?.preferredQuality ?? existing.preferredQuality,
        notificationsEnabled: data.settings?.notificationsEnabled ?? existing.notificationsEnabled,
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
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const settings = await prisma.userSettings.upsert({ where: { userId: r.user!.id }, update: {}, create: { userId: r.user!.id } });
    return { settings };
  });

  // What's playing on the person's other devices (desktop app, web player).
  app.get("/api/v1/me/now-playing", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    return { nowPlaying: getNowPlaying(r.user!.id), last: await getLastPlayback(r.user!.id).catch(() => null) };
  });
  // A live feed of the person's playback, so a device that's been taken over pauses at once
  // instead of on its next 10-second check-in. Server-sent events over a normal authed request.
  app.get("/api/v1/me/now-playing/stream", { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } }, async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    let stop = () => {};
    const { send } = openStream(req, reply, () => stop());
    send({ nowPlaying: getNowPlaying(r.user!.id) });
    stop = watchNowPlaying(r.user!.id, (np) => send({ nowPlaying: np }));
  });
  app.put("/api/v1/me/now-playing", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const body = z.object({
      deviceId: z.string().regex(/^[\w-]{8,64}$/),
      deviceName: z.string().min(1).max(40),
      track: z.record(z.unknown()).refine((t) => JSON.stringify(t).length <= 4000, "Track too big"),
      position: z.number().min(0).max(86_400),
      isPlaying: z.boolean(),
      start: z.boolean().optional().default(false),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const { start, ...report } = body.data;
    const result = reportNowPlaying(r.user!.id, report, start);
    if (result.active) await saveLastPlayback(r.user!.id, report).catch(() => {});
    return result;
  });

  // Display name, saved on the account so it follows the person to every device.
  app.patch("/api/v1/me", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const body = z.object({ username: z.string().trim().min(1).max(40) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "Use 1 to 40 characters" } });
    await prisma.user.update({ where: { id: r.user!.id }, data: { username: body.data.username } });
    updateCachedUser(r.user!.id, { username: body.data.username });
    return { username: body.data.username };
  });

  // Profile pictures. The app shrinks the picture to a small square before sending it.
  app.put("/api/v1/me/avatar", { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } }, async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const body = z.object({ image: z.string().max(800_000) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "That picture is too big" } });
    let url: string;
    try {
      url = await saveAvatar(r.user!.id, body.data.image);
    } catch (err) {
      return reply.code(400).send({ error: { code: "BAD_IMAGE", message: err instanceof Error ? err.message : "That picture can't be used" } });
    }
    const before = await prisma.user.findUnique({ where: { id: r.user!.id }, select: { profileImage: true } });
    await prisma.user.update({ where: { id: r.user!.id }, data: { profileImage: url } });
    updateCachedUser(r.user!.id, { profileImage: url });
    await removeAvatar(before?.profileImage);
    return { profileImage: url };
  });
  app.delete("/api/v1/me/avatar", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const before = await prisma.user.findUnique({ where: { id: r.user!.id }, select: { profileImage: true } });
    await prisma.user.update({ where: { id: r.user!.id }, data: { profileImage: null } });
    updateCachedUser(r.user!.id, { profileImage: null });
    await removeAvatar(before?.profileImage);
    return { profileImage: null };
  });
  app.get("/api/v1/avatars/:name", async (req, reply) => {
    const file = await readAvatar((req.params as { name: string }).name);
    if (!file) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "No such picture" } });
    // Each upload gets a new name, so the file never changes and can be cached for good.
    return reply.header("Content-Type", file.type).header("Cache-Control", "public, max-age=31536000, immutable").header("X-Content-Type-Options", "nosniff").send(file.bytes);
  });

  app.put("/api/v1/me/settings", async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const body = z.object({
      theme: z.string().optional(),
      accent: z.string().optional(),
      volume: z.number().min(0).max(1).optional(),
      explicitFilter: z.boolean().optional(),
      autoplay: z.boolean().optional(),
      crossfadeSeconds: z.number().int().min(0).max(12).optional(),
      preferredQuality: z.string().optional(),
      notificationsEnabled: z.boolean().optional(),
      preferences: z.any().optional(),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const settings = await prisma.userSettings.upsert({
      where: { userId: r.user!.id },
      update: body.data as any,
      create: { userId: r.user!.id, ...(body.data as any) },
    });
    return { settings };
  });

  // Generic playlist import by URL (Spotify URL supported; YouTube/SoundCloud via Lavalink when possible)
  app.post("/api/v1/import/playlist-url", async (req, reply) => {
    const body = z.object({ url: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "url is required" } });
    const input = body.data.url.trim();
    const isSpotify = /open\.spotify\.com\/(playlist|track)\//i.test(input) || /^spotify:(playlist|track):/i.test(input);
    const isYouTube = /youtube\.com\/(playlist\?|watch\?)/i.test(input) || /youtu\.be\//i.test(input) || /music\.youtube\.com\//i.test(input);
    const isSoundCloud = /soundcloud\.com\//i.test(input);

    if (isSpotify) {
      // Delegate to existing spotify import logic by internally calling the same handler path
      const u = new URL("http://local/api/v1/import/spotify/playlist");
      u.searchParams.set("url", input);
      // call the existing route logic by fetching our own? easier to duplicate minimal call through internal function path.
      // Fall through to Lavalink/spotify import below by reusing logic via request injection is messy; handle directly.
      try {
        const loaded = await lavalink.loadTracks(input);
        if (loaded?.loadType === "playlist" && loaded?.data?.tracks?.length) {
          const plInfo = loaded.data.info || {};
          const items = loaded.data.tracks.map((t: any, i: number) => {
            const info = t?.info || {};
            return {
              id: `import:${plInfo?.name || "playlist"}:${i}:${info.identifier || info.title || i}`,
              provider: "spotify",
              title: info.title || "Unknown Title",
              artist: info.author || "Unknown Artist",
              album: info.albumName || plInfo?.name || "Imported Playlist",
              duration: info.length ? Math.round(info.length / 1000) : 0,
              artwork: info.artworkUrl || null,
              sourceUrl: info.uri || input,
              isrc: info.isrc || null,
            };
          });
          return { playlist: { id: input, name: plInfo?.name || "Imported Spotify Playlist", description: "Imported from Spotify", artwork: items[0]?.artwork || null, owner: null, trackCount: items.length }, items, source: "spotify" };
        }
        // fallback to spotify import module
        const playlist = await importSpotifyPlaylist(input);
        const items = playlist.tracks.map((t, i) => ({
          id: `spotifyimport:${playlist.id}:${i}:${t.spotifyId || t.title}`,
          provider: "spotify",
          title: t.title,
          artist: t.artist,
          album: t.album || playlist.name,
          duration: Math.round((t.durationMs || 0) / 1000),
          artwork: t.artwork || playlist.artwork || null,
          sourceUrl: t.spotifyId ? `https://open.spotify.com/track/${t.spotifyId}` : input,
          isrc: t.isrc || null,
        }));
        return { playlist: { id: playlist.id, name: playlist.name, description: playlist.description, artwork: playlist.artwork, owner: playlist.owner, trackCount: items.length }, items, source: "spotify" };
      } catch (err) {
        return reply.code(502).send({ error: { code: "IMPORT_FAILED", message: err instanceof Error ? err.message : "Spotify import failed" } });
      }
    }

    if (isYouTube || isSoundCloud) {
      try {
        const loaded = await lavalink.loadTracks(input);
        if (!loaded || loaded.loadType === "empty" || loaded.loadType === "error") {
          return reply.code(404).send({ error: { code: "NOT_FOUND", message: "No tracks found for that URL" } });
        }
        if (loaded.loadType === "playlist" && Array.isArray(loaded.data?.tracks)) {
          const plInfo = loaded.data.info || {};
          const items = loaded.data.tracks.map((t: any, i: number) => {
            const info = t?.info || {};
            return {
              id: `import:${plInfo?.name || "playlist"}:${i}:${info.identifier || info.title || i}`,
              provider: info.sourceName || (isYouTube ? "youtube" : "soundcloud"),
              title: info.title || "Unknown Title",
              artist: info.author || "Unknown Artist",
              album: info.albumName || plInfo?.name || "Imported Playlist",
              duration: info.length ? Math.round(info.length / 1000) : 0,
              artwork: info.artworkUrl || null,
              sourceUrl: info.uri || input,
              isrc: info.isrc || null,
            };
          });
          return { playlist: { id: input, name: plInfo?.name || "Imported Playlist", description: "Imported from URL", artwork: items[0]?.artwork || null, owner: null, trackCount: items.length }, items, source: isYouTube ? "youtube" : "soundcloud" };
        }
        // Single track
        const t = loaded.loadType === "track" ? loaded.data : Array.isArray(loaded.data) ? loaded.data[0] : null;
        const info = t?.info;
        if (!info) return reply.code(404).send({ error: { code: "NOT_FOUND", message: "No tracks found" } });
        const item = { id: `import:track:${info.identifier || info.title}`, provider: info.sourceName || (isYouTube ? "youtube" : "soundcloud"), title: info.title || "Unknown", artist: info.author || "Unknown Artist", album: info.albumName || "Imported", duration: info.length ? Math.round(info.length / 1000) : 0, artwork: info.artworkUrl || null, sourceUrl: info.uri || input, isrc: info.isrc || null };
        return { playlist: { id: input, name: info.title || "Imported Track", description: "Imported from URL", artwork: info.artworkUrl || null, owner: null, trackCount: 1 }, items: [item], source: isYouTube ? "youtube" : "soundcloud" };
      } catch (err) {
        return reply.code(502).send({ error: { code: "IMPORT_FAILED", message: err instanceof Error ? err.message : "URL import failed" } });
      }
    }

    return reply.code(400).send({ error: { code: "UNSUPPORTED_URL", message: "This URL is not supported for direct import yet. Use a Spotify, YouTube, or SoundCloud playlist/track URL, or import a CSV file." } });
  });
  // Spotify playlist import (returns metadata; playback resolved on demand)
  app.get("/api/v1/import/spotify/playlist", async (req, reply) => {
    const schema = z.object({ url: z.string().min(1) });
    const parsed = schema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "url is required" } });
    const input = parsed.data.url.trim();
    try {
      // Prefer Lavalink (Spotify source manager / LavaSrc) for playlist loading.
      try {
        const loaded = await lavalink.loadTracks(input);
        if (loaded?.loadType === "playlist" && loaded?.data?.tracks?.length) {
          const plInfo = loaded.data.info || {};
          const items = loaded.data.tracks.map((t: any, i: number) => {
            const info = t?.info || {};
            const spotifyUri = info.uri && /open\.spotify\.com\/track\//i.test(info.uri) ? info.uri : null;
            return {
              id: `spotifyimport:${plInfo?.name || "playlist"}:${i}:${info.identifier || info.title || i}`,
              provider: "spotify",
              title: info.title || "Unknown Title",
              artist: info.author || "Unknown Artist",
              album: info.albumName || plInfo?.name || "Spotify Playlist",
              duration: info.length ? Math.round(info.length / 1000) : 0,
              artwork: info.artworkUrl || null,
              sourceUrl: spotifyUri || info.uri || input,
              isrc: info.isrc || null,
              spotifyId: info.identifier || null,
            };
          });
          return {
            playlist: {
              id: plInfo?.name || input,
              name: plInfo?.name || "Imported Spotify Playlist",
              description: "Imported from Spotify via Lavalink",
              artwork: items[0]?.artwork || null,
              owner: null,
              trackCount: items.length,
            },
            items,
          };
        }
        // Some Lavalink setups return tracks as "search"/"track" for links; handle gracefully.
        if (loaded?.loadType === "track" && loaded?.data) {
          const info = loaded.data.info || {};
          const item = {
            id: `spotifyimport:track:${info.identifier || info.title || "1"}`,
            provider: "spotify",
            title: info.title || "Unknown Title",
            artist: info.author || "Unknown Artist",
            album: info.albumName || "Spotify",
            duration: info.length ? Math.round(info.length / 1000) : 0,
            artwork: info.artworkUrl || null,
            sourceUrl: info.uri || input,
            isrc: info.isrc || null,
            spotifyId: info.identifier || null,
          };
          return { playlist: { id: info.identifier || input, name: info.title || "Imported Spotify Track", description: "Imported from Spotify via Lavalink", artwork: info.artworkUrl || null, owner: null, trackCount: 1 }, items: [item] };
        }
      } catch {
        // fall back to Spotify Web API
      }

      const playlist = await importSpotifyPlaylist(input);
      const items = playlist.tracks.map((t, i) => ({
        id: `spotifyimport:${playlist.id}:${i}:${t.spotifyId || t.title}`,
        provider: "spotify",
        title: t.title,
        artist: t.artist,
        album: t.album || playlist.name,
        duration: t.durationMs ? Math.round(t.durationMs / 1000) : 0,
        artwork: t.artwork || playlist.artwork || null,
        sourceUrl: t.sourceUrl || null,
        isrc: t.isrc || null,
        spotifyId: t.spotifyId || null,
      }));
      return { playlist: { id: playlist.id, name: playlist.name, description: playlist.description, artwork: playlist.artwork, owner: playlist.owner, trackCount: items.length }, items };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Spotify import failed";
      return reply.code(400).send({ error: { code: "SPOTIFY_IMPORT_FAILED", message } });
    }
  });

﻿  // --- Apple Music playlist import ---
  const appleMusicPreviewCache = new Map<string, { expiresAt: number; value: any }>();
  const APPLE_MUSIC_CACHE_TTL_MS = 10 * 60 * 1000;
  const appleMusicCacheGet = (key: string) => {
    const hit = appleMusicPreviewCache.get(key);
    if (!hit) return null;
    if (hit.expiresAt < Date.now()) { appleMusicPreviewCache.delete(key); return null; }
    return hit.value;
  };
  const appleMusicCacheSet = (key: string, value: any) => {
    // small bounded cache
    if (appleMusicPreviewCache.size > 100) {
      const now = Date.now();
      for (const [k, v] of appleMusicPreviewCache) if (v.expiresAt < now) appleMusicPreviewCache.delete(k);
      if (appleMusicPreviewCache.size > 100) {
        const first = appleMusicPreviewCache.keys().next().value;
        if (first) appleMusicPreviewCache.delete(first);
      }
    }
    appleMusicPreviewCache.set(key, { expiresAt: Date.now() + APPLE_MUSIC_CACHE_TTL_MS, value });
  };

  app.post("/api/import/apple-music", {
    config: { rateLimit: { max: 20, timeWindow: "1 minute" } },
  }, async (req, reply) => {
    const body = z.object({ url: z.string().min(1).max(2000) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "A public playlist link is required." } });

    let parsedUrl: { source: ImportSource; url: string; playlistId: string };
    try {
      parsedUrl = parseImportUrl(body.data.url);
    } catch (err: any) {
      return reply.code(400).send({ error: { code: "INVALID_URL", message: err?.message || "Invalid Apple Music playlist URL." } });
    }

    const cacheKey = `${parsedUrl.source}:${parsedUrl.playlistId}`;
    const cachedPreview = appleMusicCacheGet(cacheKey);
    if (cachedPreview) return { ...cachedPreview, cached: true };

    try {
      const playlist = await importPlaylistFromUrl(parsedUrl.url, (u) => lavalink.loadTracks(u));
      appleMusicCacheSet(cacheKey, playlist);
      return playlist;
    } catch (err: any) {
      const message = err?.message || "Failed to import that playlist.";
      const code = /not found|private|unavailable/i.test(message) ? "NOT_FOUND"
        : /invalid|only .*apple|playlist (url|link)|paste/i.test(message) ? "INVALID_URL"
        : "IMPORT_FAILED";
      return reply.code(code === "NOT_FOUND" ? 404 : code === "INVALID_URL" ? 400 : 502).send({ error: { code, message } });
    }
  });

  // Creates the playlist on Vira, matching songs against the existing music DB. Streams NDJSON progress events.
  app.post("/api/import/apple-music/create", {
    config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
  }, async (req, reply) => {
    const r = req as AuthedRequest; await requireUser(r, reply); if (reply.sent) return;
    const body = z.object({
      url: z.string().min(1).max(2000),
      name: z.string().min(1).max(120).optional(),
    }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "A public playlist link is required." } });

    let parsedUrl: { source: ImportSource; url: string; playlistId: string };
    try {
      parsedUrl = parseImportUrl(body.data.url);
    } catch (err: any) {
      return reply.code(400).send({ error: { code: "INVALID_URL", message: err?.message || "Invalid Apple Music playlist URL." } });
    }

    const cacheKey = `${parsedUrl.source}:${parsedUrl.playlistId}`;
    let playlist = appleMusicCacheGet(cacheKey);
    if (!playlist) {
      try {
        playlist = await importPlaylistFromUrl(parsedUrl.url, (u) => lavalink.loadTracks(u));
        appleMusicCacheSet(cacheKey, playlist);
      } catch (err: any) {
        const message = err?.message || "Failed to import that playlist.";
        const code = /not found|private|unavailable/i.test(message) ? "NOT_FOUND"
          : /invalid|only .*apple|playlist (url|link)|paste/i.test(message) ? "INVALID_URL"
          : "IMPORT_FAILED";
        return reply.code(code === "NOT_FOUND" ? 404 : code === "INVALID_URL" ? 400 : 502).send({ error: { code, message } });
      }
    }

    const chosenName = String(body.data.name || playlist.title || `Imported ${SOURCE_LABEL[parsedUrl.source]} Playlist`).trim().slice(0, 120) || playlist.title;
    const tracks = Array.isArray(playlist.tracks) ? playlist.tracks : [];

    startAppleImportStream(reply);

    let closed = false;
    reply.raw.on("close", () => { closed = true; });
    const send = (event: any) => {
      if (closed) return;
      try { reply.raw.write(JSON.stringify(event) + "\n"); } catch { closed = true; }
    };

    send({ type: "start", total: tracks.length, title: chosenName });

    const matched: any[] = [];
    const unmatched: any[] = [];
    const seenMatchKeys = new Set<string>();

    // Concurrency-limited matcher against existing music DB.
    const concurrency = 6;
    let cursor = 0;
    let completed = 0;

    const normalize = (s: string) => normalizeMatchText(s);
    const matchTrack = async (t: any) => {
      const titleNorm = normalize(t.title);
      const artistNorm = normalize(t.artist);
      if (!titleNorm) return null;

      // 1) Exact case-insensitive title+artist match in DB.
      const exact = await prisma.track.findFirst({
        where: {
          title: { equals: t.title, mode: "insensitive" },
          artistName: { equals: t.artist, mode: "insensitive" },
        },
        select: { id: true, provider: true, providerId: true, title: true, artistName: true, albumTitle: true, artwork: true, duration: true, sourceUrl: true, isrc: true },
      }).catch(() => null);
      if (exact) return exact;

      // 2) Normalized containment: find candidates by title contains first meaningful token, then compare normalized.
      const titleToken = titleNorm.split(" ").filter((w: string) => w.length >= 3).slice(0, 3).join(" ");
      if (titleToken) {
        const candidates = await prisma.track.findMany({
          where: {
            title: { contains: titleToken, mode: "insensitive" },
            ...(artistNorm ? { artistName: { contains: artistNorm.split(" ")[0] || artistNorm, mode: "insensitive" } } : {}),
          },
          take: 15,
          select: { id: true, provider: true, providerId: true, title: true, artistName: true, albumTitle: true, artwork: true, duration: true, sourceUrl: true, isrc: true },
        }).catch(() => [] as any[]);

        let best: any = null;
        let bestScore = 0;
        for (const c of candidates) {
          const cTitle = normalize(c.title);
          const cArtist = normalize(c.artistName || "");
          let score = 0;
          if (cTitle === titleNorm) score += 3;
          else if (cTitle && (cTitle.includes(titleNorm) || titleNorm.includes(cTitle))) score += 2;
          if (artistNorm && cArtist === artistNorm) score += 3;
          else if (artistNorm && cArtist && (cArtist.includes(artistNorm) || artistNorm.includes(cArtist))) score += 1;
          if (score > bestScore) { bestScore = score; best = c; }
        }
        // Require a strong enough match (title+artist both reasonably close).
        if (best && bestScore >= 4) return best;
      }

      // 3) Last resort: quick search in existing providers (best-effort, limited).
      try {
        const q = `${t.artist} ${t.title}`.trim().slice(0, 120);
        if (q) {
          const results = await searchTracks(q, 5, 0);
          const wantKey = trackMatchKey(t.title, t.artist);
          const found = results.find((r: any) => trackMatchKey(r.title || "", r.artist?.name || "") === wantKey)
            || results.find((r: any) => {
              const rt = normalize(r.title || "");
              const ra = normalize(r.artist?.name || "");
              return rt === titleNorm && (!artistNorm || ra === artistNorm || ra.includes(artistNorm) || artistNorm.includes(ra));
            });
          if (found) return {
            id: found.id,
            provider: found.provider,
            providerId: found.id?.includes(":") ? found.id.split(":").slice(1).join(":") : found.id,
            title: found.title,
            artistName: found.artist?.name || t.artist,
            albumTitle: found.album?.title || t.album || null,
            artwork: found.artwork || t.artwork || null,
            duration: found.duration || Math.round((t.durationMs || 0) / 1000),
            sourceUrl: found.sourceUrl || null,
            isrc: found.isrc || null,
          };
        }
      } catch {
        // ignore search failures
      }
      return null;
    };

    const worker = async () => {
      while (true) {
        if (closed) return;
        const i = cursor++;
        if (i >= tracks.length) return;
        const t = tracks[i];
        try {
          const match = await matchTrack(t);
          if (match) {
            matched.push({ sourceIndex: i, track: t, match });
          } else {
            unmatched.push({ sourceIndex: i, track: t });
          }
        } catch {
          unmatched.push({ sourceIndex: i, track: t, error: "Match failed" });
        }
        completed++;
        send({ type: "progress", completed, total: tracks.length, matched: matched.length, unmatched: unmatched.length, current: { title: t.title, artist: t.artist, index: t.index } });
      }
    };

    const workers = Array.from({ length: Math.min(concurrency, Math.max(1, tracks.length)) }, () => worker());
    await Promise.all(workers);
    if (closed) return;

    // Preserve original order in the created playlist.
    const byIndex = new Map<number, any>();
    for (const m of matched) byIndex.set(m.sourceIndex, m);
    const unmatchedSet = new Set(unmatched.map((u) => u.sourceIndex));

    const playlistTracksData = tracks.map((t: any, i: number) => {
      const m = byIndex.get(i);
      if (m?.match) {
        const db = m.match;
        return {
          position: i,
          trackId: typeof db.id === "string" && !db.id.includes(":") ? db.id : undefined,
          title: t.title,
          artistName: t.artist,
          albumTitle: t.album || db.albumTitle || null,
          artwork: t.artwork || db.artwork || null,
          duration: Math.round((t.durationMs || 0) / 1000) || Math.round(db.duration || 0),
          provider: db.provider || null,
          providerId: db.providerId || (typeof db.id === "string" ? db.id : null),
          sourceUrl: db.sourceUrl || t.url || null,
          metadata: {
            sourceId: t.songId,
            sourceUrl: t.url,
            explicit: t.explicit,
            originalPosition: t.index,
            matched: true,
            importedFrom: parsedUrl.source,
          },
        };
      }
      return {
        position: i,
        title: t.title,
        artistName: t.artist,
        albumTitle: t.album || null,
        artwork: t.artwork || null,
        duration: Math.round((t.durationMs || 0) / 1000),
        provider: parsedUrl.source,
        providerId: t.songId ? `${parsedUrl.source}:${t.songId}` : null,
        sourceUrl: t.url || null,
        metadata: {
          sourceId: t.songId,
          sourceUrl: t.url,
          explicit: t.explicit,
          originalPosition: t.index,
          matched: false,
          importedFrom: parsedUrl.source,
        },
      };
    });

    const description = [
      `Imported from ${SOURCE_LABEL[parsedUrl.source]}${playlist.creator ? ` - ${playlist.creator}` : ""}`,
      playlist.url ? `Source: ${playlist.url}` : null,
    ].filter(Boolean).join("\n");

    // Upsert by source playlist id for this user (same as Spotify behavior).
    const sourceTag = `[source:${parsedUrl.source}:${parsedUrl.playlistId}]`;
    const existing = await prisma.playlist.findFirst({
      where: { userId: r.user!.id, description: { contains: sourceTag } },
      select: { id: true },
    });

    const taggedDesc = [description, sourceTag].join(" ");
    const created = existing
      ? await prisma.playlist.update({
          where: { id: existing.id },
          data: {
            name: chosenName,
            description: taggedDesc,
            artwork: playlist.artwork || null,
            items: {
              deleteMany: {},
              create: playlistTracksData,
            },
          },
          include: { items: { orderBy: { position: "asc" } }, _count: { select: { items: true } } },
        })
      : await prisma.playlist.create({
          data: {
            userId: r.user!.id,
            name: chosenName,
            description: taggedDesc,
            artwork: playlist.artwork || null,
            isPublic: false,
            items: { create: playlistTracksData },
          },
          include: { items: { orderBy: { position: "asc" } }, _count: { select: { items: true } } },
        });

    const result = {
      type: "done",
      playlist: {
        id: created.id,
        name: created.name,
        description: created.description,
        artwork: created.artwork,
        trackCount: created._count?.items ?? created.items.length,
        source: parsedUrl.source,
        sourcePlaylistId: parsedUrl.playlistId,
      },
      imported: tracks.length,
      matched: matched.length,
      unmatched: unmatched.length,
      unmatchedTracks: unmatched.map((u: any) => ({ index: u.track.index, title: u.track.title, artist: u.track.artist })),
      warnings: playlist.warnings || [],
    };
    send(result);
    if (!closed) reply.raw.end();
  });

  // Compatibility with existing Vira frontend (minimal, no frontend rebuild)
  app.get("/api/search/tracks", async (req, reply) => {
    const parsed = qSchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: parsed.error.message } });
    const providerIds = parseProviders(parsed.data);
    const items = await searchTracks(parsed.data.q, parsed.data.limit, parsed.data.offset, providerIds);
    return { items, query: parsed.data.q, limit: parsed.data.limit, offset: parsed.data.offset, provider: providerIds?.join(",") || "unified" };
  });
  app.get("/api/tracks/trending", async (req, reply) => {
    const limit = Math.min(Math.max(parseInt((req.query as any)?.limit || "20", 10) || 20, 1), 50);
    const providerIds = parseProviders(req.query as any) ?? env.searchProviders ?? ["lavalink"];
    const items = await searchTracks("trending music", limit, 0, providerIds);
    return { items, provider: providerIds.join(",") };
  });

  // Minimal API key management (protected by API_SECRET header if set)
  app.post("/api/v1/admin/api-keys", async (req, reply) => {
    const adminSecret = env.apiSecret;
    if (adminSecret) {
      const provided = (req.headers["x-admin-secret"] as string) || "";
      if (provided !== adminSecret) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Invalid admin secret" } });
    }
    const body = z.object({ name: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: { code: "BAD_REQUEST", message: body.error.message } });
    const raw = `vira_${crypto.randomBytes(24).toString("hex")}`;
    const record = await prisma.apiKey.create({ data: { name: body.data.name, keyHash: hashKey(raw), keyPrefix: raw.slice(0, 10) } });
    return { item: { id: record.id, name: record.name, keyPrefix: record.keyPrefix, apiKey: raw, createdAt: record.createdAt } };
  });

  app.post("/api/v1/admin/api-keys/:id/revoke", async (req, reply) => {
    const adminSecret = env.apiSecret;
    if (adminSecret) {
      const provided = (req.headers["x-admin-secret"] as string) || "";
      if (provided !== adminSecret) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Invalid admin secret" } });
    }
    const { id } = req.params as { id: string };
    await prisma.apiKey.update({ where: { id }, data: { active: false, revokedAt: new Date() } });
    return { ok: true };
  });

  return app;
}

export async function startServer() {
  initCache();
  warmYtDlp();
  await connectDb();
  // Lavalink connection is best-effort (password may not be configured in local dev)
  void lavalink.connect().catch((err) => logger.warn({ err }, "Lavalink initial connect failed"));
  const app = await buildServer();
  await app.listen({ port: env.port, host: "0.0.0.0" });
  logger.info(`Vira Music API listening on http://0.0.0.0:${env.port}`);
  return app;
}
