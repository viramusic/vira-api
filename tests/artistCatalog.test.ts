import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { API_PREFIX } from "../src/http/prefixes.js";
import { registerArtistCatalog } from "../src/services/artistCatalog.js";

vi.mock("../src/cache/cache.js", () => ({
  cached: (_key: string, _opts: unknown, load: () => unknown) => load(),
}));
afterEach(() => vi.unstubAllGlobals());

async function catalogApp() {
  const app = Fastify();
  await app.register(async (api) => {
    registerArtistCatalog(api);
  }, { prefix: API_PREFIX });
  return app;
}

it("uses an exact artist match and retains available sections on a partial outage", async () => {
  const app = await catalogApp();
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.includes("search/artist")) return Response.json({ data: [{ name: "Banda", id: 2 }, { name: "Band", id: 1 }] });
    if (url.includes("/1/related")) return Response.json({ error: {} });
    if (url.includes("/1/top")) return Response.json({ data: [{ artist: { name: "Band" }, title: "One", id: 42 }] });
    return Response.json({ data: [{ id: 10, title: "Single", record_type: "single" }] });
  });
  const res = await app.inject("/v1/catalog/artist?name=band");
  expect(res.json()).toMatchObject({ id: 1, partial: true, similar: [], top: [{id: "deezer:42"}], releases: [{kind: "single"}] });
  expect((await app.inject("/v1/catalog/artist?name=unmatched")).statusCode).toBe(404);
  await app.close();
});

it("paginates release tracks in order and rejects nonnumeric ids", async () => {
  const app = await catalogApp();
  vi.stubGlobal("fetch", async (url: string) => {
    const first = url.endsWith("index=0");
    return Response.json({ data: [{ artist: { name: "Band" }, id: first ? 100 : 101 }], next: first ? "more" : undefined });
  });
  const res = await app.inject("/v1/catalog/releases/12");
  expect(res.json()).toMatchObject([{id: "deezer:100"}, {id: "deezer:101"}]);
  expect((await app.inject("/v1/catalog/releases/bad")).statusCode).toBe(400);
  await app.close();
});

it("looks up the artist photo without loading the discography", async () => {
  const app = await catalogApp();
  const request = vi.fn(async () => Response.json({ data: [
    { name: "Band", picture_medium: "artist.jpg" }
  ] }));
  vi.stubGlobal("fetch", request);
  const res = await app.inject("/v1/catalog/artist/photo?name=band");
  expect(res.json()).toEqual({ image: "artist.jpg" });
  expect(request).toHaveBeenCalledTimes(1);
  expect((await app.inject("/v1/catalog/artist/photo?name=other")).json()).toEqual({ image: "" });
  await app.close();
});
