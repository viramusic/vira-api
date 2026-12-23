import type { FastifyInstance } from "fastify";
import { cached } from "../cache/cache.js";
import { VIDEO_ID } from "../http/requestUtils.js";
import { lavalink } from "../lavalink/client.js";
import { mapLavalinkTrack } from "../providers/lavalink.js";
import { monochromeProvider } from "../providers/monochrome.js";

// What share links open. No sign-in needed.
export function registerShareRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    app.get("/api/v1/share/tracks/:videoId", async (req, reply) => {
        const { videoId } = req.params as { videoId: string };
        // Monochrome songs are shared as "mc." and their id, with ":" written as ".".
        if (/^mc\.[\w.-]{8,80}$/.test(videoId)) {
            const item = await monochromeProvider
                .getTrack?.(`monochrome:${videoId.slice(3).replace(/\./g, ":")}`)
                .catch(() => null);
            if (!item)
                return reply.code(404).send({
                    error: { code: "NOT_FOUND", message: "Song not found" },
                });
            return { item };
        }
        if (!VIDEO_ID.test(videoId))
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: "Invalid track id" },
            });
        const { item } = await cached(
            `share:song:${videoId}`,
            { ttl: 86400, keep: (v) => v.item !== null },
            async () => {
                const loaded = await lavalink
                    .loadTracks(`https://www.youtube.com/watch?v=${videoId}`)
                    .catch(() => null);
                if (loaded?.loadType !== "track") return { item: null };
                return { item: mapLavalinkTrack(loaded.data, 0) };
            },
        );
        if (!item)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Song not found" },
            });
        return { item };
    });
}
