import { describe, expect, it } from "vitest";
import { importYouTubeMusicPlaylist, parseImportUrl } from "../src/providers/playlistImport.js";

describe("parseImportUrl", () => {
  it("recognizes SoundCloud playlists and drops extra parts", () => {
    expect(parseImportUrl("soundcloud.com/liltecca/sets/we-love-you-tecca?si=abc")).toEqual({
      source: "soundcloud",
      url: "https://soundcloud.com/liltecca/sets/we-love-you-tecca",
      playlistId: "liltecca/sets/we-love-you-tecca",
    });
  });

  it("recognizes YouTube Music and YouTube playlist links", () => {
    const id = "RDCLAK5uy_kmPRjHDECIcuVwnKsx2Ng7fyNgFKWNJFs";
    for (const u of [`https://music.youtube.com/playlist?list=${id}`, `https://www.youtube.com/playlist?list=${id}`]) {
      expect(parseImportUrl(u)).toEqual({ source: "youtube_music", url: `https://music.youtube.com/playlist?list=${id}`, playlistId: id });
    }
  });

  it("rejects single songs and other services", () => {
    expect(() => parseImportUrl("https://soundcloud.com/liltecca/ransom")).toThrow(/playlist/);
    expect(() => parseImportUrl("https://music.youtube.com/watch?v=abc")).toThrow(/list=/);
    expect(() => parseImportUrl("https://open.spotify.com/playlist/x")).toThrow(/Apple Music, SoundCloud or YouTube Music/);
  });
});

describe("importYouTubeMusicPlaylist", () => {
  it("cleans Topic channels and video suffixes", async () => {
    const load = async () => ({
      loadType: "playlist",
      data: {
        info: { name: "Mix" },
        tracks: [
          { info: { title: "Blinding Lights", author: "The Weeknd - Topic", length: 200000, identifier: "a1" } },
          { info: { title: "Drake - God's Plan (Official Video)", author: "DrakeVEVO", length: 199000, identifier: "b2" } },
        ],
      },
    });
    const p = await importYouTubeMusicPlaylist("https://music.youtube.com/playlist?list=PL1234567890", load);
    expect(p.title).toBe("Mix");
    expect(p.tracks.map((t) => [t.index, t.artist, t.title])).toEqual([
      [1, "The Weeknd", "Blinding Lights"],
      [2, "Drake", "God's Plan"],
    ]);
  });
});
