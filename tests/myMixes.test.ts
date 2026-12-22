import { describe, expect, it, vi } from "vitest";
vi.mock("../src/db/prisma.js", () => ({ prisma: {} }));
import { mixesSchema, newMixes, seedsFromHistory } from "../src/services/myMixesService.js";

const h = (artistName: string, title: string, extra = {}) => ({ title, artistName, albumTitle: null, artwork: "https://x.test/a.jpg", duration: 100, provider: "monochrome", providerId: `monochrome:${title}`, ...extra });
const track = { id: "1", title: "a", artist: "b", album: "", duration: 1, cover: "" };
const mix = (artist: string) => ({ artist, cover: "", tracks: Array(5).fill(track) });

describe("My Mixes", () => {
  it("ranks artists and songs by plays, ignoring local files and one-off plays", () => {
    const seeds = seedsFromHistory([h("SZA", "Snooze"), h("Drake, Future", "A"), h("Drake", "B"), h("Drake", "B"), h("SZA", "Snooze"), h("Once", "X"), h("Me", "L", { providerId: "local_1" }), h("Me", "L", { providerId: "local_1" })]);
    expect(seeds.map((s) => [s.artist, s.plays])).toEqual([["Drake", 3], ["SZA", 2]]);
    expect(seeds[0]!.tracks.map((t) => t.title)).toEqual(["B", "A"]);
  });
  it("keeps the first device's mix and never goes past six", () => {
    expect(newMixes(["Drake"], [mix("drake"), mix("SZA"), mix("SZA")]).map((m) => m.artist)).toEqual(["SZA"]);
    expect(newMixes(["1", "2", "3", "4", "5"], [mix("6"), mix("7")])).toHaveLength(1);
  });
  it("doesn't store links that aren't web addresses", () => {
    const parsed = mixesSchema.parse({ mixes: [{ artist: "A", cover: "javascript:x", tracks: Array(5).fill({ ...track, sourceUrl: "file:///c" }) }] });
    expect(parsed.mixes[0]!.cover).toBe("");
    expect(parsed.mixes[0]!.tracks[0]!.sourceUrl).toBeUndefined();
  });
});
