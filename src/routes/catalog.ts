import type { FastifyInstance } from "fastify";
import { getProvider } from "../providers/index.js";
import { registerArtistCatalog } from "../services/artistCatalog.js";
import { getTrackById } from "../services/resolveService.js";
import { searchTracks } from "../services/searchService.js";

export function registerCatalogRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    app.get("/api/v1/tracks/:id", async (req, reply) => {
        const { id } = req.params as { id: string };
        const track = await getTrackById(id);
        if (!track)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Track not found" },
            });
        return { item: track };
    });

    app.get("/api/v1/tracks/:id/related", async (req, reply) => {
        const { id } = req.params as { id: string };
        const track = await getTrackById(id);
        if (!track)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Track not found" },
            });
        const items = await searchTracks(
            `${track.artist.name} ${track.title}`,
            10,
            0,
        );
        return { items: items.filter((t) => t.id !== track.id).slice(0, 10) };
    });

    registerArtistCatalog(app);

    app.get("/api/v1/artists/:id", async (req, reply) => {
        const { id } = req.params as { id: string };
        const provider = getProvider(id.split(":")[0]);
        const item = await provider?.getArtist?.(id);
        if (!item)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Artist not found" },
            });
        return { item };
    });
    app.get("/api/v1/artists/:id/tracks", async (req, reply) => {
        const { id } = req.params as { id: string };
        const provider = getProvider(id.split(":")[0]);
        const items = (await provider?.getArtistTracks?.(id, 50, 0)) ?? [];
        return { items };
    });
    app.get("/api/v1/artists/:id/albums", async (req, reply) => {
        const { id } = req.params as { id: string };
        const provider = getProvider(id.split(":")[0]);
        const items = (await provider?.getArtistAlbums?.(id, 50, 0)) ?? [];
        return { items };
    });

    app.get("/api/v1/albums/:id", async (req, reply) => {
        const { id } = req.params as { id: string };
        const provider = getProvider(id.split(":")[0]);
        const item = await provider?.getAlbum?.(id);
        if (!item)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Album not found" },
            });
        return { item };
    });
    app.get("/api/v1/albums/:id/tracks", async (req, reply) => {
        const { id } = req.params as { id: string };
        const provider = getProvider(id.split(":")[0]);
        const items = (await provider?.getAlbumTracks?.(id, 100, 0)) ?? [];
        return { items };
    });
}
