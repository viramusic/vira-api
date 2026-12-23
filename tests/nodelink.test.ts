import { afterEach, beforeEach, expect, it, vi } from "vitest";
const m = vi.hoisted(() => ({ lavalink: vi.fn(), youtube: vi.fn(), env: { nodelink: { url: "https://node.test", password: "p" } } }));
vi.mock("../src/config/env.js", () => ({ env: m.env }));
vi.mock("../src/config/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("../src/cache/cache.js", () => ({ cached: (_: string, _o: unknown, run: () => unknown) => run() }));
vi.mock("../src/services/searchService.js", () => ({ searchTracks: async () => [] }));
vi.mock("../src/providers/monochrome.js", () => ({ monochromeProvider: {} }));
vi.mock("../src/providers/index.js", () => ({ getProvider: () => null }));
vi.mock("../src/lavalink/client.js", () => ({ lavalink: { loadTracks: m.lavalink } }));
vi.mock("../src/providers/youtubeStream.js", () => ({ resolveYouTubeAudio: m.youtube, extractVideoId: () => null }));

const found = (title: string) => ({ loadType: "search", data: [{ encoded: "e", info: { title, author: "Drake", length: 1000, uri: "https://www.youtube.com/watch?v=LP6wKYLccKI" } }] });
const load = async () => (await import("../src/services/resolveService.js")).resolvePlayback;
beforeEach(() => { vi.resetModules(); m.lavalink.mockReset().mockResolvedValue(found("from lavalink")); m.youtube.mockReset().mockResolvedValue(null); m.env.nodelink.url = "https://node.test"; });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("races NodeLink and Lavalink and takes the faster answer", async () => {
  m.youtube.mockResolvedValue("yt-url");
  const f = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(found("from nodelink")));
  let release!: (value: unknown) => void;
  m.lavalink.mockReturnValue(new Promise((resolve) => (release = resolve)));
  expect(await (await load())({ query: "Drake Headlines" })).toMatchObject({ source: "nodelink->youtube", url: "yt-url", lavalink: { info: { title: "from nodelink" } } });
  expect(f).toHaveBeenCalledTimes(1);
  expect(m.lavalink).toHaveBeenCalledTimes(1);
  release(found("from lavalink"));
});

it("uses Lavalink when NodeLink finds nothing", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ loadType: "empty", data: {} }));
  expect((await (await load())({ query: "x" })).source).toBe("lavalink");
});

it("uses Lavalink when NodeLink refuses, and leaves it alone for five minutes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const f = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("Just a moment...", { status: 403 }));
  const resolve = await load();
  for (let i = 0; i < 3; i++) expect((await resolve({ query: "x" })).source).toBe("lavalink");
  expect(f).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
  await resolve({ query: "x" });
  expect(f).toHaveBeenCalledTimes(2);
});

it("is skipped when it isn't set up", async () => {
  m.env.nodelink.url = "";
  const f = vi.spyOn(globalThis, "fetch");
  expect((await (await load())({ query: "x" })).source).toBe("lavalink");
  expect(f).not.toHaveBeenCalled();
});
