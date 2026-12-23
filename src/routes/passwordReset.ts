import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { cacheDelete } from "../cache/cache.js";
import {
    checkResetLink,
    requestReset,
    resetPassword,
} from "../services/authService.js";
import { inboxFor } from "../services/emailAddress.js";
import { emailOn } from "../services/emailService.js";
import { loginFailKey } from "./auth.js";

const failure = (code: string, message: string) => ({
    error: { code, message },
});
const EXPIRED = failure(
    "LINK_EXPIRED",
    "This link doesn't work any more. Ask for a new one.",
);

/** Choosing a new password with a link from an email. */
export function registerPasswordResetRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    app.post(
        "/api/v1/auth/forgot",
        { config: { rateLimit: { max: 10, timeWindow: "10 minutes" } } },
        async (req, reply) => {
            const body = z
                .object({ email: z.string().trim().email().max(254) })
                .safeParse(req.body);
            if (!body.success)
                return reply
                    .code(400)
                    .send(failure("BAD_REQUEST", "Enter a valid email address."));
            if (!emailOn())
                return reply
                    .code(503)
                    .send(
                        failure(
                            "EMAIL_OFF",
                            "Vira can't send emails right now. Try again later.",
                        ),
                    );
            // Not waited for: a slower answer would give away that the account exists.
            void requestReset(body.data.email).catch((err) =>
                req.log.error({ err }, "Password reset email failed"),
            );
            return { ok: true, inbox: await inboxFor(body.data.email) };
        },
    );

    app.post(
        "/api/v1/auth/reset/check",
        { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
        async (req, reply) => {
            const body = z
                .object({ token: z.string().max(200) })
                .safeParse(req.body);
            const found = body.success
                ? await checkResetLink(body.data.token)
                : null;
            return found ?? reply.code(410).send(EXPIRED);
        },
    );

    app.post(
        "/api/v1/auth/reset",
        { config: { rateLimit: { max: 10, timeWindow: "10 minutes" } } },
        async (req, reply) => {
            const body = z
                .object({
                    token: z.string().max(200),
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
                    .send(
                        failure(
                            "BAD_REQUEST",
                            "Use at least 8 characters, with letters and numbers.",
                        ),
                    );
            const result = await resetPassword(
                body.data.token,
                body.data.password,
            );
            if (!result) return reply.code(410).send(EXPIRED);
            await cacheDelete(loginFailKey(result.user.email)).catch(() => {}); // wrong guesses from before don't count now
            return result;
        },
    );
}
