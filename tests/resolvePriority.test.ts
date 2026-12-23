import { expect, it, vi } from "vitest";
import { resolvePlayback } from "../src/services/resolveService.js";

const { search, stream, load, youtube } = vi.hoisted(() => ({
  search: vi.fn(), stream: vi.fn(), load: vi.fn(), youtube: vi.fn(),
}));
vi.mock("../src/services/searchService.js", () => ({ searchTracks: search }));
vi.mock("../src/providers/monochrome.js", () => ({ monochromeProvider: { resolveByTrackId: stream } }));
vi.mock("../src/providers/index.js", () => ({ getProvider: () => ({ resolvePlayback: stream }) }));
vi.mock("../src/config/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("../src/cache/cache.js", () => ({ cached: (_: string, opts: unknown, run: () => unknown) => run() }));
vi.mock("../src/lavalink/client.js", () => ({ lavalink: { loadTracks: load } }));
vi.mock("../src/providers/youtubeStream.js", () => ({ resolveYouTubeAudio: youtube, extractVideoId: () => null }));

const track = { provider: "monochrome", id: "monochrome:1", title: "3AM", artist: { name: "FattMack" } };
const lavalinkFound = { loadType: "search", data: [{ encoded: "test", info: { uri: "https://youtu.be/abcdefghijk" } }] };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

it("races Monochrome and YouTube and takes whichever finds audio first", async () => {
  const query = "FattMack 3AM";
  search.mockResolvedValue([track]);
  load.mockResolvedValue(lavalinkFound);

  const mc = deferred<{ url: string } | null>();
  const yt = deferred<string | null>();
  stream.mockReturnValue(mc.promise);
  youtube.mockReturnValue(yt.promise);

  const viaYoutube = resolvePlayback({ query });
  await vi.waitFor(() => expect(youtube).toHaveBeenCalled());
  yt.resolve("yt-url");
  expect((await viaYoutube).url).toBe("yt-url");

  vi.clearAllMocks();
  search.mockResolvedValue([track]);
  load.mockResolvedValue(lavalinkFound);
  const mc2 = deferred<{ url: string } | null>();
  const yt2 = deferred<string | null>();
  stream.mockReturnValue(mc2.promise);
  youtube.mockReturnValue(yt2.promise);

  const viaMonochrome = resolvePlayback({ query });
  await vi.waitFor(() => expect(stream).toHaveBeenCalled());
  mc2.resolve({ url: "mc-url" });
  expect((await viaMonochrome).url).toBe("mc-url");
  yt2.resolve("yt-url");
});

it.each(["empty", "missing stream", "error"])("falls back to YouTube when Monochrome is %s", async mode => {
  vi.clearAllMocks();
  const query = "FattMack 3AM";
  search.mockResolvedValue(mode === "empty" ? [] : [track]);
  if (mode === "error") stream.mockRejectedValue(new Error("offline"));
  else stream.mockResolvedValue(mode === "success" ? { url: "mc-url" } : null);
  load.mockResolvedValue(lavalinkFound);
  youtube.mockResolvedValue("yt-url");
  const result = await resolvePlayback({ query });
  expect(search).toHaveBeenCalledWith(query, 5, 0, ["monochrome"]);
  expect(stream).toHaveBeenCalledTimes(mode === "empty" ? 0 : 1);
  expect(result.url).toBe("yt-url");
  expect(load).toHaveBeenCalledWith("ytsearch:" + query);
});
