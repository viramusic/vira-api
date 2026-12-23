import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";

export function hashKey(key: string) {
    return crypto.createHash("sha256").update(key).digest("hex");
}

/** Constant-time check; hashing first keeps both buffers the same length. */
export function adminSecretMatches(expected: string, provided: string) {
    if (!expected || !provided) return false;
    const a = crypto.createHash("sha256").update(expected).digest();
    const b = crypto.createHash("sha256").update(provided).digest();
    return crypto.timingSafeEqual(a, b);
}

function authorizeAdmin(req: FastifyRequest, reply: FastifyReply): boolean {
    const expected = env.apiSecret;
    if (!expected) {
        reply.code(503).send({
            error: {
                code: "ADMIN_NOT_CONFIGURED",
                message: "Admin access is disabled until API_SECRET is configured.",
            },
        });
        return false;
    }
    const provided = String(req.headers["x-admin-secret"] || "");
    if (!adminSecretMatches(expected, provided)) {
        reply.code(401).send({
            error: { code: "UNAUTHORIZED", message: "Invalid admin secret" },
        });
        return false;
    }
    return true;
}

const ADMIN_RATE = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

/** API key management. Always requires API_SECRET and the x-admin-secret header. */
export function registerAdminRoutes(app: FastifyInstance<any, any, any, any>) {
    app.post(
        "/api/v1/admin/api-keys",
        ADMIN_RATE,
        async (req, reply) => {
            if (!authorizeAdmin(req, reply)) return;
            const body = z
                .object({ name: z.string().trim().min(1).max(100) })
                .safeParse(req.body);
            if (!body.success)
                return reply.code(400).send({
                    error: {
                        code: "BAD_REQUEST",
                        message: body.error.message,
                    },
                });
            const raw = `vira_${crypto.randomBytes(24).toString("hex")}`;
            const record = await prisma.apiKey.create({
                data: {
                    name: body.data.name,
                    keyHash: hashKey(raw),
                    keyPrefix: raw.slice(0, 10),
                },
            });
            return {
                item: {
                    id: record.id,
                    name: record.name,
                    keyPrefix: record.keyPrefix,
                    apiKey: raw,
                    createdAt: record.createdAt,
                },
            };
        },
    );

    app.post(
        "/api/v1/admin/api-keys/:id/revoke",
        ADMIN_RATE,
        async (req, reply) => {
            if (!authorizeAdmin(req, reply)) return;
            const { id } = req.params as { id: string };
            const result = await prisma.apiKey.updateMany({
                where: { id },
                data: { active: false, revokedAt: new Date() },
            });
            if (result.count === 0)
                return reply.code(404).send({
                    error: { code: "NOT_FOUND", message: "API key not found" },
                });
            return { ok: true };
        },
    );
}
