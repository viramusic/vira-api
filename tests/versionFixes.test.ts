import { beforeEach, expect, it, vi } from "vitest";
import { resolvePlayback } from "../src/services/resolveService.js";
import { titleAsked } from "../src/services/songMatch.js";

const m = vi.hoisted(() => ({ search: vi.fn(), all: vi.fn(), stream: vi.fn(), get: vi.fn(), youtube: vi.fn(), load: vi.fn() }));
vi.mock("../src/services/searchService.js", () => ({ searchTracks: m.search }));
vi.mock("../src/providers/monochrome.js", () => ({
  monochromeProvider: { resolveByTrackId: m.stream, getTrack: m.get, searchTracks: m.search },
  searchAllVersions: m.all,
  resolveAlternateVersion: async () => null,
}));
vi.mock("../src/providers/index.js", () => ({ getProvider: () => ({}) }));
vi.mock("../src/config/logger.js", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));
vi.mock("../src/cache/cache.js", () => ({ cached: (_: string, opts: unknown, run: () => unknown) => run() }));
vi.mock("../src/lavalink/client.js", () => ({ lavalink: { loadTracks: m.load } }));
vi.mock("../src/providers/youtubeStream.js", () => ({ resolveYouTubeAudio: m.youtube, extractVideoId: () => null }));

const song = (id: string, title: string, artist: string, isrc: string, explicit: boolean) =>
  ({ id: `monochrome:${id}`, provider: "monochrome", title, artist: { id: "a", name: artist }, duration: 200, isrc, explicit }) as any;
const labelled = song("labelled", "God's Plan", "Drake", "USCM51800004", true);
const real = song("real", "God's Plan", "Drake", "USCM51800005", false);
const meek = song("meek", "Nightmares To Dreams", "Meek Mill", "QM24S2604416", true);

beforeEach(() => {
  vi.resetAllMocks();
  m.stream.mockImplementation(async (id: string) => ({ url: `mc:${id}` }));
  m.all.mockResolvedValue([labelled, real]);
  m.get.mockResolvedValue(labelled);
});

it("plays the real explicit file when the labels are swapped", async () => {
  m.search.mockResolvedValue([labelled]);
  expect((await resolvePlayback({ query: "Drake God's Plan" })).url).toBe("mc:real");
  expect((await resolvePlayback({ query: "Drake God's Plan", provider: "monochrome", trackId: "monochrome:labelled" })).url).toBe("mc:real");
  expect((await resolvePlayback({ query: "Drake God's Plan", cleanOnly: true })).url).toBe("mc:labelled");
});

it("still plays the song when the real file is missing", async () => {
  m.search.mockResolvedValue([labelled]);
  m.all.mockResolvedValue([labelled]);
  expect((await resolvePlayback({ query: "Drake God's Plan" })).url).toBe("mc:labelled");
});

it("uses the official video when every release is clean", async () => {
  m.search.mockResolvedValue([meek]);
  const query = "Meek Mill Nightmares To Dreams";
  m.youtube.mockResolvedValue("yt-url");
  expect((await resolvePlayback({ query })).url).toBe("yt-url");
  m.youtube.mockResolvedValue(null);
  const app = await resolvePlayback({ query, playsVideos: true });
  expect(app.url).toBeUndefined();
  expect(app.lavalink?.info.uri).toContain("CwKb85C0ZuA");
  expect((await resolvePlayback({ query })).url).toBe("mc:meek"); // the website can't play the video
});

it("looks elsewhere instead of playing a song with another name", async () => {
  m.search.mockResolvedValue([song("x", "24/7 (feat. Ella Mai)", "Meek Mill", "USAT21812596", true)]);
  m.load.mockResolvedValue({ loadType: "search", data: [{ encoded: "e", info: { uri: "https://youtu.be/kiUIkL4aZ5o", title: "Meek Mill - God Did" } }] });
  m.youtube.mockResolvedValue("yt-url");
  expect((await resolvePlayback({ query: "Meek Mill Meek Mill - God Did (Official Video)" })).url).toBe("yt-url");
});

it("knows a title despite its extras", () => {
  const t = (title: string) => song("t", title, "A", "", true);
  expect(titleAsked("Queen Bohemian Rhapsody", t("Bohemian Rhapsody - Remastered 2011"))).toBe(true);
  expect(titleAsked("Tyga Taste", t("Taste (feat. Offset)"))).toBe(true);
  expect(titleAsked("Meek Mill God Did", t("Fall Thru"))).toBe(false);
});
