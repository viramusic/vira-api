import type {
    FastifyInstance,
    FastifyBaseLogger,
    RawServerDefault,
    RawRequestDefaultExpression,
    RawReplyDefaultExpression,
} from "fastify";
import { z } from "zod";
import { cached } from "../cache/cache.js";
import { discover } from "./discover.js";

export type Artist = {
    id: number;
    name: string;
    picture_big?: string;
    picture_medium?: string;
    picture_xl?: string;
};
export type Album = {
    id: number;
    title: string;
    cover_big?: string;
    release_date: string;
    record_type: string;
    genre_id?: number;
};
export type Song = {
    id: number;
    title: string;
    artist: Artist;
    duration: number;
    album?: Album;
    isrc?: string;
};
export type Page<T> = { data: T[]; next?: string };

export async function catalog<T>(path: string): Promise<T> {
    return cached(
        "deezer:v1:" + path,
        { ttl: 3600, stale: 86400 },
        async () => {
            const res = await fetch("https://api.deezer.com/" + path, {
                signal: AbortSignal.timeout(8000),
            });
            if (!res.ok) throw new Error("Catalog unavailable");
            const payload = (await res.json()) as T & { error?: unknown };
            if (payload.error) throw new Error("Catalog unavailable");
            return payload;
        },
    );
}

export const artist = (a: Artist) => ({
    id: a.id,
    name: a.name,
    image: a.picture_big || a.picture_medium || a.picture_xl || "",
});
export const song = (t: Song) => ({
    id: "deezer:" + t.id,
    title: t.title,
    artist: t.artist.name,
    duration: t.duration,
    album: t.album?.title || "",
    cover: t.album?.cover_big || "",
    isrc: t.isrc,
});
const key = (s: string) =>
    s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

export async function findArtist(name: string) {
    const { data } = await catalog<Page<Artist>>(
        "search/artist?limit=20&q=" + encodeURIComponent(name),
    );
    return data.find((a) => key(a.name) === key(name));
}

async function pages<T>(path: string) {
    const result: T[] = [];
    for (;;) {
        const page = await catalog<Page<T>>(
            path + "?limit=100&index=" + result.length,
        );
        result.push(...page.data);
        if (!page.next || !page.data.length) return result;
        if (result.length >= 5000) throw new Error("Catalog too large");
    }
}

export async function artistProfile(input: { id?: string; name?: string }) {
    const a = input.id
        ? await catalog<Artist>("artist/" + input.id)
        : await findArtist(input.name!);
    if (!a) return null;
    const base = "artist/" + a.id;
    const [top, releases, related] = await Promise.all([
        catalog<Page<Song>>(base + "/top?limit=10").catch(() => null),
        pages<Album>(base + "/albums").catch(() => null),
        catalog<Page<Artist>>(base + "/related?limit=12").catch(() => null),
    ]);
    if (!top && !releases && !related) throw new Error("Catalog unavailable");
    return {
        ...artist(a),
        top: top?.data.map(song) ?? [],
        similar: related?.data.map(artist) ?? [],
        partial: !top || !releases || !related,
        releases:
            releases
                ?.map((r) => ({
                    id: r.id,
                    title: r.title,
                    cover: r.cover_big || "",
                    date: r.release_date,
                    kind: r.record_type,
                }))
                .sort((a, b) => (b.date || "").localeCompare(a.date || "")) ??
            [],
    };
}

export function registerArtistCatalog<L extends FastifyBaseLogger>(
    app: FastifyInstance<
        RawServerDefault,
        RawRequestDefaultExpression<RawServerDefault>,
        RawReplyDefaultExpression<RawServerDefault>,
        L
    >,
) {
    const id = z.string().regex(/^[1-9]\d{0,14}$/);
    app.get("/catalog/artist/photo", async (req, reply) => {
        const parsed = z
            .object({ name: z.string().trim().min(1).max(180) })
            .safeParse(req.query);
        if (!parsed.success)
            return reply
                .code(400)
                .send({ error: { message: "Choose an artist." } });
        try {
            const match = await findArtist(parsed.data.name);
            return {
                image:
                    match?.picture_medium || (match ? artist(match).image : ""),
            };
        } catch {
            return reply
                .code(502)
                .send({ error: { message: "Artist photo unavailable." } });
        }
    });
    app.get("/catalog/artist", async (req, reply) => {
        const parsed = z
            .union([
                z.object({ id }),
                z.object({ name: z.string().trim().min(1).max(180) }),
            ])
            .safeParse(req.query);
        if (!parsed.success)
            return reply
                .code(400)
                .send({ error: { message: "Choose an artist." } });
        try {
            const profile = await artistProfile(parsed.data);
            if (profile) return profile;
            return reply
                .code(404)
                .send({
                    error: { message: "No matching artist in the catalog." },
                });
        } catch {
            return reply
                .code(502)
                .send({
                    error: {
                        message:
                            "Artist catalog unavailable. Try again shortly.",
                    },
                });
        }
    });
    app.get("/catalog/discover", async (req, reply) => {
        const parsed = z
            .object({
                artist: z.preprocess(
                    (v) => (Array.isArray(v) ? v : [v]),
                    z.array(z.string().trim().min(1).max(180)).min(1).max(10),
                ),
            })
            .safeParse(req.query);
        if (!parsed.success)
            return reply
                .code(400)
                .send({ error: { message: "Choose an artist." } });
        try {
            return await discover(parsed.data.artist);
        } catch {
            return reply
                .code(502)
                .send({ error: { message: "Suggestions unavailable." } });
        }
    });
    app.get("/catalog/releases/:id", async (req, reply) => {
        const parsed = z.object({ id }).safeParse(req.params);
        if (!parsed.success)
            return reply
                .code(400)
                .send({ error: { message: "Invalid release." } });
        try {
            return (
                await pages<Song>("album/" + parsed.data.id + "/tracks")
            ).map(song);
        } catch {
            return reply
                .code(502)
                .send({ error: { message: "Could not load this release." } });
        }
    });
}
