import { expect, it, vi } from "vitest";
import { resolvePlayback } from "../src/services/resolveService.js";

const { search, stream, load } = vi.hoisted(() => ({
  search: vi.fn(), stream: vi.fn(), load: vi.fn(),
}));
vi.mock("../src/services/searchService.js", () => ({ searchTracks: search }));
vi.mock("../src/providers/monochrome.js", () => ({ monochromeProvider: { resolveByTrackId: stream } }));
vi.mock("../src/providers/index.js", () => ({ getProvider: () => ({ resolvePlayback: stream }) }));
vi.mock("../src/config/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("../src/cache/cache.js", () => ({ cached: (_: string, opts: unknown, run: () => unknown) => run() }));
vi.mock("../src/lavalink/client.js", () => ({ lavalink: { loadTracks: load } }));
vi.mock("../src/providers/youtubeStream.js", () => ({ resolveYouTubeAudio: async () => "yt-url" }));

it.each(["success", "empty", "missing stream", "error"])("Monochrome first: %s", async mode => {
  vi.clearAllMocks();
  const query = "FattMack 3AM";
  const track = { provider: "monochrome", id: "monochrome:1", title: "3AM", artist: { name: "FattMack" } };
  search.mockResolvedValue(mode === "empty" ? [] : [track]);
  if (mode === "error") stream.mockRejectedValue(new Error("offline"));
  else stream.mockResolvedValue(mode === "success" ? { url: "mc-url" } : null);
  load.mockResolvedValue({ loadType: "search", data: [{ encoded: "test", info: { uri: "https://youtu.be/abcdefghijk" } }] });
  const result = await resolvePlayback({ query });
  expect(search).toHaveBeenCalledWith(query, 5, 0, ["monochrome"]);
  expect(stream).toHaveBeenCalledTimes(mode === "empty" ? 0 : 1);
  if (mode === "success") {
    expect(result.url).toBe("mc-url");
    expect(load).not.toHaveBeenCalled();
  } else {
    expect(result.url).toBe("yt-url");
    expect(load).toHaveBeenCalledWith("ytsearch:" + query);
    expect((mode === "empty" ? search : stream).mock.invocationCallOrder[0]).toBeLessThan(load.mock.invocationCallOrder[0]);
  }
});
