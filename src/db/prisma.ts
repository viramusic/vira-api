import { PrismaClient } from "@prisma/client";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";

export const prisma = new PrismaClient({
    log: env.isProd ? ["error", "warn"] : ["warn", "error"],
});

export async function connectDb(): Promise<boolean> {
    try {
        await prisma.$connect();
        await prisma.$queryRaw`SELECT 1`;
        logger.info("PostgreSQL connected");
        return true;
    } catch (err) {
        logger.error({ err }, "PostgreSQL connection failed");
        return false;
    }
}

export async function dbHealth(): Promise<{ ok: boolean; detail?: string }> {
    try {
        await prisma.$queryRaw`SELECT 1`;
        return { ok: true };
    } catch (err) {
        return {
            ok: false,
            detail: err instanceof Error ? err.message : "db error",
        };
    }
}
