import type { FastifyInstance } from "fastify";
import { cached, cacheStatus } from "../cache/cache.js";
import { publicConfig } from "../config/env.js";
import { dbHealth } from "../db/prisma.js";
import { lavalink } from "../lavalink/client.js";
import { providersStatus } from "../providers/index.js";
import { ytDlpStatus } from "../providers/ytDlpWorker.js";

const HEALTH_CACHE_SECONDS = 5;
const HEALTH_STALE_SECONDS = 30;

export function registerHealthRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    // Cheap liveness for load balancers/uptime checks: no database or upstream probes.
    app.get("/api/v1/live", async () => ({
        status: "ok",
        app: "Vira Music API",
        version: "1.0.0",
        time: new Date().toISOString(),
    }));

    app.get("/api/v1/health", async () => {
        const probes = await cached(
            "health:services",
            { ttl: HEALTH_CACHE_SECONDS, stale: HEALTH_STALE_SECONDS },
            async () => {
                const [db, cache, providers, lavalinkHealth] =
                    await Promise.all([
                        dbHealth(),
                        cacheStatus(),
                        providersStatus(),
                        lavalink.health(),
                    ]);
                return {
                    database: { ok: db.ok },
                    cache: { type: cache.type, ok: cache.ok },
                    lavalink: {
                        online: Boolean(
                            (lavalinkHealth as { online?: unknown })?.online,
                        ),
                        sessionReady: Boolean(
                            (lavalinkHealth as { sessionReady?: unknown })
                                ?.sessionReady,
                        ),
                    },
                    // Details and raw error messages are logged server-side, not exposed here.
                    providers: providers.map((p) => ({
                        id: p.id,
                        name: p.name,
                        status: p.status,
                    })),
                    ytDlp: { running: ytDlpStatus().running },
                };
            },
        );
        return {
            status: probes.database.ok ? "ok" : "degraded",
            app: "Vira Music API",
            version: "1.0.0",
            config: publicConfig(),
            services: probes,
            time: new Date().toISOString(),
        };
    });

    const providerStatusItems = () =>
        cached("health:providers", { ttl: 10, stale: 30 }, async () =>
            (await providersStatus()).map((p) => ({
                id: p.id,
                name: p.name,
                status: p.status,
            })),
        );

    app.get("/api/v1/providers", async () => ({
        items: (await providerStatusItems()).map(({ id, name }) => ({
            id,
            name,
        })),
    }));
    app.get("/api/v1/providers/status", async () => ({
        items: await providerStatusItems(),
    }));
}
