import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
    cacheDelete,
    cacheGetSecure,
    cacheIncrement,
    cacheSet,
    cacheTake,
} from "../cache/cache.js";
import { env } from "../config/env.js";
import { HttpError } from "../http/errors.js";
import { bearerToken, requestSession } from "../middleware/auth.js";
import {
    linkOAuthAccount,
    loginEmail,
    logoutByToken,
    registerEmail,
    signInOAuth,
    type OAuthProfile,
} from "../services/authService.js";
import { decryptToken, encryptToken } from "../services/tokenCrypto.js";

type OAuthState = {
    provider: string;
    redirectTo: string;
    verify: boolean;
    createdAt: number;
};

type OAuthOutcome =
    | { token: string }
    | { link: { token: string; email: string; provider: string } };

type PendingLink = {
    profile: OAuthProfile;
    userId: string;
    expires: number;
};

const OAUTH_STATE_TTL_SEC = 10 * 60;
const DESKTOP_CODE_TTL_SEC = 2 * 60;
const LINK_TTL_SEC = 10 * 60;
const MAX_LINK_TRIES = 5;
const LOGIN_FAIL_LIMIT = 10;
const LOGIN_FAIL_WINDOW_SEC = 15 * 60;

const oauthStateKey = (state: string) => `oauth:state:${state}`;
const desktopCodeKey = (code: string) => `oauth:desktop:${code}`;
const pendingLinkKey = (token: string) => `oauth:link:${token}`;
const pendingLinkTriesKey = (token: string) => `oauth:link:tries:${token}`;

/** Pending link requests wait in the shared cache, so seal provider tokens even there. */
function sealProfileTokens(profile: OAuthProfile): OAuthProfile {
    return {
        ...profile,
        accessToken: profile.accessToken
            ? encryptToken(profile.accessToken) ?? undefined
            : profile.accessToken,
        refreshToken: profile.refreshToken
            ? encryptToken(profile.refreshToken) ?? undefined
            : profile.refreshToken,
    };
}
function unsealProfileTokens(profile: OAuthProfile): OAuthProfile {
    return {
        ...profile,
        accessToken: profile.accessToken
            ? decryptToken(profile.accessToken) ?? undefined
            : profile.accessToken,
        refreshToken: profile.refreshToken
            ? decryptToken(profile.refreshToken) ?? null
            : profile.refreshToken,
    };
}
export const loginFailKey = (email: string) =>
    `auth:login:fail:${crypto
        .createHash("sha256")
        .update(email.trim().toLowerCase())
        .digest("hex")}`;

const oauthError = (message: string, details?: Record<string, unknown>) => {
    const err = new HttpError(502, message, "OAUTH_FAILED");
    if (details) (err as { details?: unknown }).details = details;
    return err;
};

function sendAuthFailure(
    req: FastifyRequest,
    reply: FastifyReply,
    err: any,
    fallback: string,
) {
    const status = Number(err?.statusCode);
    if (Number.isInteger(status) && status >= 400 && status < 500) {
        return reply.code(status).send({
            error: {
                code:
                    typeof err?.code === "string" &&
                    /^[A-Z][A-Z0-9_]*$/.test(err.code)
                        ? err.code
                        : "AUTH_ERROR",
                message: err?.message || fallback,
            },
        });
    }
    req.log.error({ err }, fallback);
    return reply.code(500).send({
        error: { code: "INTERNAL_ERROR", message: fallback },
    });
}

// The session token is sent to this address, so only accept Vira's own origins.
// No trailing slash: the callback appends "/#..." or "/?...".
// The desktop app listens on a random local port with a secret path.
const DESKTOP_REDIRECT = /^http:\/\/127\.0\.0\.1:\d{2,5}\/[a-zA-Z0-9]{32,64}$/;

function safeRedirect(requested: unknown) {
    if (DESKTOP_REDIRECT.test(String(requested || "")))
        return String(requested);
    const fallback = (env.appWebUrl || "https://open.vira.wtf").replace(
        /\/+$/,
        "",
    );
    const url = String(requested || "").replace(/\/+$/, "");
    const allowed = [
        fallback,
        "https://open.vira.wtf",
        "http://localhost:1420",
        "http://tauri.localhost",
        "https://tauri.localhost",
        "tauri://localhost",
    ];
    return allowed.includes(url) ? url : fallback;
}

function oauthRedirectUri(provider: "google" | "discord") {
    const configured =
        provider === "google"
            ? env.google.redirectUri
            : env.discord.redirectUri;
    if (configured) return configured;
    // default to local API callback
    const base = env.apiPublicUrl || `http://localhost:${env.port}`;
    return `${base}/api/v1/auth/oauth/${provider}/callback`;
}

function tokenLifetime(tokenJson: any): Date | null {
    const seconds = Number(tokenJson?.expires_in);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return new Date(Date.now() + seconds * 1000);
}

async function fetchOAuthProfile(
    provider: "google" | "discord",
    code: string,
): Promise<OAuthProfile> {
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
            signal: AbortSignal.timeout(10_000),
        });
        const tokenJson = await tokenRes.json().catch(() => ({}) as any);
        if (!tokenRes.ok)
            throw oauthError("Google sign-in failed. Try again.", {
                provider,
                status: tokenRes.status,
                error: (tokenJson as any)?.error,
            });
        const accessToken = (tokenJson as any).access_token;
        const userRes = await fetch(
            "https://openidconnect.googleapis.com/v1/userinfo",
            {
                headers: { Authorization: `Bearer ${accessToken}` },
                signal: AbortSignal.timeout(10_000),
            },
        );
        const profile = await userRes.json().catch(() => ({}) as any);
        if (!userRes.ok || !profile?.sub || !profile?.email)
            throw oauthError("Google sign-in failed. Try again.", {
                provider,
                status: userRes.status,
            });
        return {
            provider: "google",
            providerAccountId: String(profile.sub),
            email: String(profile.email),
            emailVerified:
                profile.email_verified === true ||
                profile.email_verified === "true",
            username: profile.name || profile.given_name || undefined,
            profileImage: profile.picture || null,
            accessToken,
            refreshToken:
                typeof tokenJson.refresh_token === "string"
                    ? tokenJson.refresh_token
                    : null,
            expiresAt: tokenLifetime(tokenJson),
            scope:
                typeof tokenJson.scope === "string"
                    ? tokenJson.scope
                    : "openid email profile",
            tokenType:
                typeof tokenJson.token_type === "string"
                    ? tokenJson.token_type
                    : "Bearer",
        };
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
        signal: AbortSignal.timeout(10_000),
    });
    const tokenJson = await tokenRes.json().catch(() => ({}) as any);
    if (!tokenRes.ok)
        throw oauthError("Discord sign-in failed. Try again.", {
            provider,
            status: tokenRes.status,
            error: (tokenJson as any)?.error,
        });
    const accessToken = (tokenJson as any).access_token;
    const userRes = await fetch("https://discord.com/api/users/@me", {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(10_000),
    });
    const profile = await userRes.json().catch(() => ({}) as any);
    if (!userRes.ok || !profile?.id || !profile?.email)
        throw oauthError("Discord sign-in failed. Try again.", {
            provider,
            status: userRes.status,
        });
    const avatar = profile.avatar
        ? `https://cdn.discordapp.com/avatars/${profile.id}/${profile.avatar}.png`
        : null;
    return {
        provider: "discord",
        providerAccountId: String(profile.id),
        email: String(profile.email),
        emailVerified: profile.verified === true,
        username: profile.global_name || profile.username || undefined,
        profileImage: avatar,
        accessToken,
        refreshToken:
            typeof tokenJson.refresh_token === "string"
                ? tokenJson.refresh_token
                : null,
        expiresAt: tokenLifetime(tokenJson),
        scope:
            typeof tokenJson.scope === "string" ? tokenJson.scope : null,
        tokenType:
            typeof tokenJson.token_type === "string"
                ? tokenJson.token_type
                : "Bearer",
    };
}

export function registerAuthRoutes(app: FastifyInstance<any, any, any, any>) {
    // Apps that can wait for the email say so with `verify`. Older ones show this as the reason they can't sign in yet.
    const mustVerify = (email: string) =>
        `Confirm your email first. Open the link we sent to ${email}, then sign in.`;

    app.post(
        "/api/v1/auth/register",
        { config: { rateLimit: { max: 20, timeWindow: "1 hour" } } },
        async (req, reply) => {
            const body = z
                .object({
                    email: z.string().email(),
                    password: z.string().min(8).max(200),
                    username: z.string().min(1).max(40).optional(),
                    verify: z.boolean().optional(),
                })
                .safeParse(req.body);
            if (!body.success)
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: body.error.message,
                    },
                });
            try {
                const result = await registerEmail(body.data);
                if (!result.user.emailVerified && !body.data.verify)
                    return reply.code(403).send({
                        error: {
                            code: "EMAIL_NOT_VERIFIED",
                            message: mustVerify(result.user.email),
                        },
                    });
                return reply.code(201).send(result);
            } catch (err: any) {
                return sendAuthFailure(req, reply, err, "Registration failed");
            }
        },
    );

    app.post(
        "/api/v1/auth/login",
        { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const body = z
                .object({
                    email: z.string().email(),
                    password: z.string().min(1).max(200),
                    verify: z.boolean().optional(),
                })
                .safeParse(req.body);
            if (!body.success)
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: body.error.message,
                    },
                });
            const failKey = loginFailKey(body.data.email);
            // Reserve an attempt atomically before checking the password, so a burst of
            // parallel guesses can't all pass a stale count and bypass the limit.
            const attempts = await cacheIncrement(
                failKey,
                LOGIN_FAIL_WINDOW_SEC,
            );
            if (attempts > LOGIN_FAIL_LIMIT)
                return reply.code(429).send({
                    error: {
                        code: "TOO_MANY_ATTEMPTS",
                        message:
                            "Too many sign-in attempts. Wait a few minutes, then try again.",
                    },
                });
            try {
                const result = await loginEmail(body.data);
                await cacheDelete(failKey).catch(() => {});
                if (!result.user.emailVerified && !body.data.verify)
                    return reply.code(403).send({
                        error: {
                            code: "EMAIL_NOT_VERIFIED",
                            message: mustVerify(result.user.email),
                        },
                    });
                return result;
            } catch (err: any) {
                return sendAuthFailure(req, reply, err, "Login failed");
            }
        },
    );

    app.post("/api/v1/auth/logout", async (req, reply) => {
        const token = bearerToken(req);
        if (token) await logoutByToken(token).catch(() => {});
        return { ok: true };
    });

    app.get("/api/v1/auth/me", async (req, reply) => {
        if (!bearerToken(req))
            return reply.code(401).send({
                error: {
                    code: "UNAUTHORIZED",
                    message: "Missing auth token",
                },
            });
        const session = await requestSession(req);
        if (!session)
            return reply.code(401).send({
                error: {
                    code: "UNAUTHORIZED",
                    message: "Invalid or expired session",
                },
            });
        return { user: session.user };
    });

    // OAuth (Google / Discord)
    app.get(
        "/api/v1/auth/oauth/:provider/start",
        { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const { provider } = req.params as { provider: string };
            if (provider !== "google" && provider !== "discord")
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: "Unsupported provider",
                    },
                });

            let authorizeUrl: string;
            if (provider === "google") {
                if (!env.google.clientId || !env.google.clientSecret)
                    return reply.code(400).send({
                        error: {
                            code: "NOT_CONFIGURED",
                            message:
                                "Google OAuth is not configured on the server (GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET).",
                        },
                    });
                authorizeUrl = "https://accounts.google.com/o/oauth2/v2/auth";
            } else {
                if (!env.discord.clientId || !env.discord.clientSecret)
                    return reply.code(400).send({
                        error: {
                            code: "NOT_CONFIGURED",
                            message:
                                "Discord OAuth is not configured on the server (DISCORD_CLIENT_ID/DISCORD_CLIENT_SECRET).",
                        },
                    });
                authorizeUrl = "https://discord.com/api/oauth2/authorize";
            }

            const redirectTo = safeRedirect((req.query as any)?.redirect);
            const state = crypto.randomBytes(24).toString("hex");
            // Single-use security value: don't seed any server's local memory copy.
            await cacheSet(
                oauthStateKey(state),
                {
                    provider,
                    redirectTo,
                    verify: (req.query as any)?.verify === "1",
                    createdAt: Date.now(),
                } satisfies OAuthState,
                OAUTH_STATE_TTL_SEC,
                { local: false },
            );

            const u = new URL(authorizeUrl);
            u.searchParams.set("client_id", provider === "google" ? env.google.clientId : env.discord.clientId);
            u.searchParams.set("redirect_uri", oauthRedirectUri(provider));
            u.searchParams.set("response_type", "code");
            u.searchParams.set("state", state);
            if (provider === "google") {
                u.searchParams.set("scope", "openid email profile");
                u.searchParams.set("prompt", "consent select_account");
                u.searchParams.set("access_type", "offline");
            } else {
                u.searchParams.set("scope", "identify email");
                u.searchParams.set("prompt", "consent");
            }
            return { url: u.toString() };
        },
    );

    // Desktop sign-ins get a short-lived code instead of the token, so the token never reaches browser history.
    app.post(
        "/api/v1/auth/oauth/exchange",
        { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const parsed = z
                .object({ code: z.string().min(1).max(200) })
                .safeParse(req.body);
            const entry = parsed.success
                ? await cacheTake<OAuthOutcome>(
                      desktopCodeKey(parsed.data.code),
                  )
                : null;
            if (!entry)
                return reply.code(400).send({
                    error: {
                        code: "INVALID_CODE",
                        message: "This sign-in expired. Try again.",
                    },
                });
            return entry;
        },
    );

    app.post(
        "/api/v1/auth/oauth/link",
        { config: { rateLimit: { max: 15, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const body = z
                .object({
                    linkToken: z.string().min(1).max(200),
                    password: z.string().min(1).max(200),
                })
                .safeParse(req.body);
            if (!body.success)
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: "Enter your password.",
                    },
                });
            const { linkToken, password } = body.data;
            const key = pendingLinkKey(linkToken);
            const triesKey = pendingLinkTriesKey(linkToken);
            const pending = await cacheGetSecure<PendingLink>(key);
            if (!pending || pending.expires < Date.now()) {
                await cacheDelete(key);
                await cacheDelete(triesKey);
                return reply.code(410).send({
                    error: {
                        code: "LINK_EXPIRED",
                        message:
                            "This link request expired. Go back and sign in again.",
                    },
                });
            }
            // Atomically counted, so parallel guesses can't slip past the limit.
            const ttl = Math.max(
                1,
                Math.min(
                    LINK_TTL_SEC,
                    Math.ceil((pending.expires - Date.now()) / 1000),
                ),
            );
            const tries = await cacheIncrement(triesKey, ttl);
            if (tries > MAX_LINK_TRIES) {
                await cacheDelete(key);
                await cacheDelete(triesKey);
                return reply.code(410).send({
                    error: {
                        code: "LINK_EXPIRED",
                        message:
                            "This link request expired. Go back and sign in again.",
                    },
                });
            }
            const claimKey = `${key}:claim`;
            const claim = await cacheIncrement(claimKey, 30);
            if (claim > 1)
                return reply.code(410).send({
                    error: {
                        code: "LINK_EXPIRED",
                        message:
                            "This link request expired. Go back and sign in again.",
                    },
                });
            try {
                const result = await linkOAuthAccount(
                    unsealProfileTokens(pending.profile),
                    pending.userId,
                    password,
                );
                if (!result) {
                    await cacheDelete(claimKey);
                    return reply.code(401).send({
                        error: {
                            code: "WRONG_PASSWORD",
                            message: "That password isn't right. Try again.",
                        },
                    });
                }
                await Promise.all([
                    cacheDelete(key),
                    cacheDelete(triesKey),
                    cacheDelete(claimKey),
                ]);
                return result;
            } catch (err) {
                await cacheDelete(claimKey);
                throw err;
            }
        },
    );

    app.get(
        "/api/v1/auth/oauth/:provider/callback",
        { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const { provider } = req.params as { provider: string };
            const query = req.query as Record<string, unknown>;
            const code = typeof query.code === "string" ? query.code : "";
            const state = typeof query.state === "string" ? query.state : "";
            const error = typeof query.error === "string" ? query.error : "";
            if (provider !== "google" && provider !== "discord")
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: "Unsupported provider",
                    },
                });
            const stateKey = state ? oauthStateKey(state) : null;
            // Atomically consumed: a state can only be used once, even with concurrent callbacks.
            const st = stateKey
                ? await cacheTake<OAuthState>(stateKey)
                : null;
            const redirectTo =
                st?.redirectTo || env.appWebUrl || "https://open.vira.wtf";
            const desktop = DESKTOP_REDIRECT.test(redirectTo);
            const fail = (message: string) =>
                reply.redirect(
                    `${redirectTo}${desktop ? "?error=" : "/?oauth_error="}${encodeURIComponent(message)}`,
                );
            if (error) return fail("Sign-in was cancelled or denied.");
            if (
                !code ||
                !st ||
                st.provider !== provider ||
                Date.now() - st.createdAt > OAUTH_STATE_TTL_SEC * 1000
            )
                return fail("Invalid OAuth state");
            try {
                const profile = await fetchOAuthProfile(provider, code);
                const result = await signInOAuth(profile);
                if (
                    result.status === "signed_in" &&
                    !result.verified &&
                    !st.verify
                ) {
                    await logoutByToken(result.token);
                    return fail(mustVerify(profile.email));
                }
                const now = Date.now();
                let outcome: OAuthOutcome;
                if (result.status === "link_required") {
                    const linkToken = crypto
                        .randomBytes(32)
                        .toString("hex");
                    await cacheSet(
                        pendingLinkKey(linkToken),
                        {
                            profile: sealProfileTokens(profile),
                            userId: result.userId,
                            expires: now + LINK_TTL_SEC * 1000,
                        } satisfies PendingLink,
                        LINK_TTL_SEC,
                        { local: false },
                    );
                    outcome = {
                        link: {
                            token: linkToken,
                            email: result.email,
                            provider,
                        },
                    };
                } else {
                    outcome = { token: result.token };
                }
                if (desktop) {
                    const oneTime = crypto
                        .randomBytes(32)
                        .toString("hex");
                    await cacheSet(
                        desktopCodeKey(oneTime),
                        outcome,
                        DESKTOP_CODE_TTL_SEC,
                        { local: false },
                    );
                    return reply.redirect(`${redirectTo}?code=${oneTime}`);
                }
                // Pass token via URL fragment (not sent to servers). Frontend will read and store it.
                const frag = new URLSearchParams(
                    "link" in outcome
                        ? {
                              oauth_link: outcome.link.token,
                              oauth_email: outcome.link.email,
                              oauth_provider: provider,
                          }
                        : {
                              oauth_token: outcome.token,
                              oauth_provider: provider,
                          },
                ).toString();
                return reply.redirect(`${redirectTo}/#${frag}`);
            } catch (err: any) {
                const status = Number(err?.statusCode);
                if (
                    Number.isInteger(status) &&
                    status >= 400 &&
                    status < 500
                )
                    return fail(err?.message || "OAuth failed");
                req.log.error(
                    { err, details: err?.details },
                    "OAuth callback failed",
                );
                return fail("Sign-in couldn't be completed. Try again.");
            }
        },
    );

    // OAuth config status
    app.get("/api/v1/auth/providers", async () => {
        return {
            google: {
                configured: Boolean(
                    env.google.clientId && env.google.clientSecret,
                ),
            },
            discord: {
                configured: Boolean(
                    env.discord.clientId && env.discord.clientSecret,
                ),
            },
            emailPassword: { enabled: true },
        };
    });
}
