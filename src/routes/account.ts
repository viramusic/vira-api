import { readFile } from "node:fs/promises";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { env } from "../config/env.js";
import {
    bearerToken,
    requestSession,
    requireUser,
    type AuthedRequest,
} from "../middleware/auth.js";
import { sendError } from "../http/errors.js";
import { apiPath } from "../http/prefixes.js";
import {
    checkVerifyLink,
    confirmEmail,
    resendVerification,
    setPassword,
} from "../services/authService.js";
import { inboxFor } from "../services/emailAddress.js";
import { registerPasswordResetRoutes } from "./passwordReset.js";

const esc = (v: string) =>
    v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const STYLE = `body{margin:0;min-height:100vh;display:grid;place-items:center;background:#e4e4e6;color:#17171a;font:16px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif;padding:24px;box-sizing:border-box}
main{width:100%;max-width:400px}svg{width:52px;height:52px;display:block}h1{margin:24px 0 8px;font-size:28px;line-height:1.2;letter-spacing:-.03em}p{margin:0;color:#5f5f68;overflow-wrap:anywhere}b{color:#17171a;font-weight:600}
button,a{display:inline-block;margin-top:24px;padding:13px 24px;border:0;border-radius:12px;background:#b5d6ff;color:#0c2142;font-family:inherit;font-size:16px;line-height:1.25;font-weight:600;text-decoration:none;cursor:pointer}button:focus-visible,a:focus-visible{outline:2px solid #2a64e0;outline-offset:3px}
@media(prefers-color-scheme:dark){body{background:#101012;color:#f3f3f5}p{color:#9c9ca6}b{color:#f3f3f5}}`;
const LOGO = `<svg viewBox="0 0 96 96" aria-hidden="true"><rect width="96" height="96" rx="21" fill="#b5d6ff"/><g fill="#0c2142" transform="translate(19.2 25.6) scale(1.28)"><path d="M4 0H11A4 4 0 0 1 15 4V19.6C15 21.5 17.3 22.4 18.6 21L37.4 1.3A4 4 0 0 1 40.3 0H41A4 4 0 0 1 45 4V8.5A4 4 0 0 1 43.9 11.3L23.4 33.6A4.5 4.5 0 0 1 20.1 35H4A4 4 0 0 1 0 31V4A4 4 0 0 1 4 0Z"/><circle cx="38.5" cy="28.5" r="6.5"/></g></svg>`;

function page(
    reply: FastifyReply,
    status: number,
    title: string,
    html: string,
) {
    return reply
        .code(status)
        .headers({
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy":
                "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
            "Referrer-Policy": "no-referrer", // the link is in the address
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        })
        .send(
            `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} · Vira</title><style>${STYLE}</style></head><body><main>${LOGO}<h1>${title}</h1>${html}</main></body></html>`,
        );
}
const expired = (reply: FastifyReply) =>
    page(
        reply,
        410,
        "This link doesn't work any more",
        "<p>It may have expired, or you asked for a newer one. Open Vira and choose “Send it again”.</p>",
    );

/** Confirming an email address, and setting a password. */
export function registerAccountRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    registerPasswordResetRoutes(app);
    // The confirm button on our own page is a plain form with nothing in it.
    app.addContentTypeParser(
        "application/x-www-form-urlencoded",
        { parseAs: "string", bodyLimit: 1024 },
        (_req, _body, done) => done(null, {}),
    );

    const tokenOf = (req: { query: unknown }) => {
        const token = (req.query as { token?: unknown } | null)?.token;
        return typeof token === "string" ? token : "";
    };
    // Mail scanners open links by themselves, so opening one only asks. The button confirms.
    app.get("/auth/verify",
        { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const token = tokenOf(req);
            const found = await checkVerifyLink(token);
            if (!found) return expired(reply);
            return page(
                reply,
                200,
                "Confirm your email",
                `<p>Use <b>${esc(found.email)}</b> for your Vira account.</p><form method="post" action="${apiPath("/auth/verify")}?token=${encodeURIComponent(token)}"><button autofocus>Confirm email</button></form>`,
            );
        },
    );
    app.post("/auth/verify",
        { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
        async (req, reply) => {
            if (!(await confirmEmail(tokenOf(req)))) return expired(reply);
            return page(
                reply,
                200,
                "You're all set",
                `<p>Go back to Vira and it will carry on. You can close this tab.</p><a href="${esc(env.appWebUrl)}">Open Vira in the browser</a>`,
            );
        },
    );

    app.post("/auth/verify/resend",
        { config: { rateLimit: { max: 10, timeWindow: "10 minutes" } } },
        async (req, reply) => {
            const session = await requestSession(req);
            if (!session)
                return reply
                    .code(401)
                    .send({
                        error: {
                            code: "UNAUTHORIZED",
                            message: "Sign in again.",
                        },
                    });
            const result = await resendVerification(session.user.id);
            if (!result || result.sent) return { ok: true };
            if (result.reason === "wait")
                return reply
                    .code(429)
                    .send({
                        error: {
                            code: "WAIT",
                            message: `Wait ${result.wait} seconds, then try again.`,
                        },
                        wait: result.wait,
                    });
            if (result.reason === "limit")
                return reply
                    .code(429)
                    .send({
                        error: {
                            code: "LIMIT",
                            message:
                                "That's a lot of emails for one day. Check your spam folder, or try again tomorrow.",
                        },
                    });
            return reply
                .code(502)
                .send({
                    error: {
                        code: "NOT_SENT",
                        message:
                            "The email couldn't be sent. Try again in a moment.",
                    },
                });
        },
    );
    app.get("/auth/inbox", async (req, reply) => {
        const session = await requestSession(req);
        if (!session)
            return reply
                .code(401)
                .send({
                    error: { code: "UNAUTHORIZED", message: "Sign in again." },
                });
        return { inbox: await inboxFor(session.user.email) };
    });

    app.put("/me/password",
        { config: { rateLimit: { max: 8, timeWindow: "15 minutes" } } },
        async (req, reply) => {
            const r = req as AuthedRequest;
            await requireUser(r, reply);
            if (reply.sent) return;
            const body = z
                .object({
                    current: z.string().max(200).optional(),
                    password: z
                        .string()
                        .min(8)
                        .max(200)
                        .regex(/[A-Za-z]/)
                        .regex(/[0-9]/),
                })
                .safeParse(req.body);
            if (!body.success)
                return reply
                    .code(400)
                    .send({
                        error: {
                            code: "BAD_REQUEST",
                            message:
                                "Use at least 8 characters, with letters and numbers.",
                        },
                    });
            try {
                await setPassword(r.user!.id, body.data, bearerToken(req));
                return { ok: true };
            } catch (err) {
                return sendError(req, reply, err);
            }
        },
    );
}

/** Public email assets, mounted under EMAIL_PREFIX. */
export function registerEmailRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    let header: Promise<Buffer> | null = null;
    app.get("/header.png", async (_req, reply) => {
        header ??= readFile(
            new URL("../../assets/email/header.png", import.meta.url),
        );
        return reply
            .headers({
                "Content-Type": "image/png",
                "Cache-Control": "public, max-age=604800",
            })
            .send(await header);
    });
}
