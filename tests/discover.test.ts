import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { registerArtistCatalog } from "../src/services/artistCatalog.js";
import { discover } from "../src/services/discover.js";

vi.mock("../src/cache/cache.js", () => ({
    cached: (_key: string, _opts: unknown, load: () => unknown) => load(),
}));
afterEach(() => vi.unstubAllGlobals());

const now = Date.parse("2026-12-24");
const by = (id: number, name: string) => ({ id, name });
const answers: Record<string, unknown> = {
    genre: [by(0, "All"), by(116, "Rap"), by(165, "R&B")],
    "search/artist?limit=20&q=Ken": [by(1, "Ken")],
    "search/artist?limit=20&q=Sza": [by(2, "Sza")],
    "artist/1/related": [by(10, "Yeat"), by(11, "Carti"), by(2, "Sza")],
    "artist/2/related": [by(12, "Summer"), by(11, "Carti")],
    "artist/1/radio": [
        { id: 1, title: "Mine", artist: by(1, "Ken") },
        ...[2, 3, 4].map((id) => ({ id, title: "S" + id, artist: by(10, "Yeat") })),
        { id: 5, title: "Both", artist: by(11, "Carti") },
    ],
    "artist/2/radio": [{ id: 6, title: "Both", artist: by(11, "Carti") }],
    "artist/1/albums": [{ id: 100, title: "Old", release_date: "2024-01-01", genre_id: 116 }],
    "artist/10/albums": [
        { id: 101, title: "New", release_date: "2026-12-01", genre_id: 116, record_type: "album" },
        { id: 102, title: "New (Clean)", release_date: "2026-12-01", genre_id: 116 },
        { id: 103, title: "Later", release_date: "2027-02-01", genre_id: 165 },
        { id: 104, title: "No date", release_date: "0000-00-00", genre_id: 116 },
    ],
    // The same song, listed under the other artist too.
    "artist/12/albums": [{ id: 106, title: "Single (feat. Summer)", release_date: "2026-12-20", genre_id: 165 }],
    "artist/2/albums": [{ id: 105, title: "Single", release_date: "2026-12-20", genre_id: 165 }],
};
const stub = (extra: Record<string, unknown> = {}) =>
    vi.stubGlobal("fetch", async (url: string) => {
        const path = url.replace("https://api.deezer.com/", "");
        const all = { ...answers, ...extra };
        const hit = Object.keys(all).find((k) => path === k || path.startsWith(k + "?"));
        const data = hit ? all[hit] : [];
        return Response.json(data ? { data } : { error: { code: 4 } });
    });

it("suggests artists, new releases and songs from the artists played", async () => {
    stub();
    const d = await discover(["Ken", "Sza", "ken", "Nobody"], now);
    expect(d.genres).toEqual(["Rap", "R&B"]);
    // Close to both comes first; artists already played aren't suggested.
    expect(d.artists.map((a) => a.name)).toEqual(["Carti", "Yeat", "Summer"]);
    expect(d.artists[1]).toMatchObject({ like: "Ken", genre: "Rap" });
    // Newest first, one per title, nothing old, undated or not out yet.
    expect(d.releases.map((r) => r.title)).toEqual(["Single", "New"]);
    expect(d.releases[1]).toMatchObject({ artist: { name: "Yeat" }, genre: "Rap", kind: "album" });
    expect(d.songs).toHaveLength(1);
    expect(d.songs[0].tracks.map((t) => t.title)).toEqual(["S2", "S3", "Both"]);
});

it("still answers when parts of the catalog fail", async () => {
    stub({ genre: null, "artist/1/radio": null, "artist/10/albums": null });
    const d = await discover(["Ken"], now);
    expect(d.genres).toEqual([]);
    expect(d.songs).toEqual([]);
    expect(d.artists).toHaveLength(3);
});

it("takes one or several artists and needs at least one", async () => {
    stub();
    const app = Fastify();
    registerArtistCatalog(app);
    expect((await app.inject("/catalog/discover?artist=Ken")).json().artists).toHaveLength(3);
    expect((await app.inject("/catalog/discover?artist=Ken&artist=Sza")).statusCode).toBe(200);
    expect((await app.inject("/catalog/discover")).statusCode).toBe(400);
    expect((await app.inject("/catalog/discover?artist=")).statusCode).toBe(400);
    await app.close();
});
