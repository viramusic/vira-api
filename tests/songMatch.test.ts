import { describe, expect, it } from "vitest";
import { cleanedQueries, pickVersion } from "../src/services/songMatch.js";

const t = (artist: string, title: string, explicit: boolean, album = "") =>
  ({ id: `${title}:${explicit}`, provider: "monochrome", title, artist: { id: artist, name: artist }, album: { id: null, title: album }, duration: 1, explicit } as any);

describe("cleanedQueries", () => {
  it.each([
    ["Zeddy Will Zeddy Will - Bow Bow Bow (Official Video)", "Zeddy Will Bow Bow Bow"],
    ["theofficialGloRilla GloRilla, Megan Thee Stallion - Wanna Be", "GloRilla Wanna Be"],
    ["theofficialGloRilla TGIF", "GloRilla TGIF"],
    ["RapXtreme Lil M.U. - Top of Cars", "Lil M.U. Top of Cars"],
    ["JTWORLD JT - DOD (Official Audio)", "JT DOD"],
    ["TrimOfficial Trim - Boat Remix (Feat. YKNiece, BunnaB) [Official Music Video]", "Trim Boat Remix"],
    ["Kaliii Kaliii - Area Codes (Official Music Video)", "Kaliii Area Codes"],
  ])("%s", (messy, clean) => expect(cleanedQueries(messy)).toContain(clean));

  it("leaves a plain name alone", () => expect(cleanedQueries("Drake Headlines")).toEqual([]));
});

describe("pickVersion", () => {
  it("prefers the explicit release, and the clean one when asked", () => {
    const list = [t("Drake", "Headlines", false), t("Drake", "Headlines", true)];
    expect(pickVersion("Drake Headlines", list)?.explicit).toBe(true);
    expect(pickVersion("Drake Headlines", list, true)?.explicit).toBe(false);
  });
  it("doesn't trade a clean song for an explicit remix, DJ mix or different song", () => {
    const list = [t("A", "Song", false), t("A", "Song (Remix)", true), t("A", "Song (Mixed)", true, "Hits (DJ Mix)"), t("B", "Song", true), t("A", "Other", true)];
    expect(pickVersion("A Song", list)?.title).toBe("Song");
    expect(pickVersion("A Song", list)?.artist.name).toBe("A");
    expect(pickVersion("A Song Remix", list)?.title).toBe("Song (Remix)");
  });
  it("returns nothing when no result is the song", () => expect(pickVersion("Latto GYATT", [t("Ice Spice", "Deli", true)])).toBeNull());
});
