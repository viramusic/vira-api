import { startServer } from "./server.js";
import { logger } from "./config/logger.js";
import { closeCache } from "./cache/cache.js";
import { prisma } from "./db/prisma.js";
import { lavalink } from "./lavalink/client.js";
import { stopYtDlp } from "./providers/ytDlpWorker.js";

let closing = false;

async function shutdown(signal: string) {
    if (closing) return;
    closing = true;
    logger.info({ signal }, "Shutting down Vira Music API");
    // Don't let a hung connection keep the process alive forever.
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    stopYtDlp();
    try {
        await Promise.allSettled([
            app?.close(),
            lavalink.stop(),
            closeCache(),
            prisma.$disconnect(),
        ]);
        logger.info("Shutdown complete");
        process.exit(0);
    } catch (err) {
        logger.error({ err }, "Shutdown failed");
        process.exit(1);
    }
}

let app: Awaited<ReturnType<typeof startServer>> | null = null;

startServer()
    .then((server) => {
        app = server;
    })
    .catch((err) => {
        logger.error({ err }, "Failed to start Vira Music API");
        process.exit(1);
    });

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
