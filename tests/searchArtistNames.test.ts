import { expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  providers: [] as any[],
}));
vi.mock("../src/cache/cache.js", () => ({
  cached: (_key: string, _opts: unknown, run: () => unknown) => run(),
}));
vi.mock("../src/lavalink/client.js", () => ({ lavalink: {} }));
vi.mock("../src/providers/index.js", () => ({
  providers: m.providers,
  getProvidersByIds: () => m.providers,
}));

it("merges the same artist and song across providers under the plain name", async () => {
  m.providers.splice(
    0,
    m.providers.length,
    {
      id: "monochrome",
      searchTracks: vi.fn().mockResolvedValue([
        { provider: "monochrome", id: "monochrome:1", title: "God's Plan", artist: { id: "1", name: "Drake" }, album: { title: "Scorpion" } },
      ]),
      searchArtists: vi.fn().mockResolvedValue([]),
      searchAlbums: vi.fn().mockResolvedValue([]),
    },
    {
      id: "lavalink",
      searchTracks: vi.fn().mockResolvedValue([
        { provider: "lavalink", id: "lavalink:abc", title: "Drake - God's Plan (Official Video)", artist: { id: "", name: "DrakeVEVO" }, album: { title: null } },
        { provider: "lavalink", id: "lavalink:def", title: "God's Plan", artist: { id: "", name: "Drake - Topic" }, album: { title: null } },
      ]),
      searchArtists: vi.fn().mockResolvedValue([
        { provider: "lavalink", id: "lavalink:artist:1", name: "DrakeVEVO" },
      ]),
      searchAlbums: vi.fn().mockResolvedValue([
        { provider: "lavalink", id: "lavalink:album:1", title: "Scorpion", artist: { id: "", name: "Drake - Topic" } },
      ]),
    },
    {
      id: "musicbrainz",
      searchTracks: vi.fn().mockResolvedValue([]),
      searchArtists: vi.fn().mockResolvedValue([
        { provider: "musicbrainz", id: "musicbrainz:1", name: "Drake" },
      ]),
      searchAlbums: vi.fn().mockResolvedValue([
        { provider: "musicbrainz", id: "musicbrainz:album:1", title: "Scorpion", artist: { id: "", name: "Drake" } },
      ]),
    },
  );
  const { searchAlbums, searchArtists, searchTracks } = await import(
    "../src/services/searchService.js"
  );

  const tracks = await searchTracks("drake", 20);
  expect(tracks).toHaveLength(1);
  expect(tracks[0].artist.name).toBe("Drake");

  const artists = await searchArtists("drake", 20);
  expect(artists).toHaveLength(1);
  expect(artists[0].name).toBe("Drake");

  const albums = await searchAlbums("scorpion", 20);
  expect(albums).toHaveLength(1);
  expect(albums[0].artist.name).toBe("Drake");
});
