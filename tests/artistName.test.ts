import { describe, expect, it } from "vitest";
import { cleanArtistName, songTitleKey } from "../src/services/artistName.js";

describe("cleanArtistName", () => {
  it("takes provider extras off the artist name", () => {
    expect(cleanArtistName("Drake - Topic")).toBe("Drake");
    expect(cleanArtistName("DrakeVEVO")).toBe("Drake");
    expect(cleanArtistName("Drake Official Artist Channel")).toBe("Drake");
    expect(cleanArtistName("Drake - Official Audio")).toBe("Drake");
    expect(cleanArtistName("Drake (Official Video)")).toBe("Drake");
  });

  it("uses the video name when the channel is a label or network", () => {
    expect(cleanArtistName("OVO Sound", "Drake - God's Plan (Official Video)")).toBe("Drake");
    expect(cleanArtistName("Rap City TV", "Drake - God's Plan")).toBe("Drake");
  });

  it("doesn't take a song name with a dash for the artist", () => {
    expect(cleanArtistName("Pink Floyd", "Wish You Were Here - Live")).toBe("Pink Floyd");
    expect(cleanArtistName("Drake", "God's Plan - Remix")).toBe("Drake");
    expect(cleanArtistName("Drake", "God's Plan - Something Else")).toBe("Drake");
  });

  it("leaves plain and placeholder names alone", () => {
    expect(cleanArtistName("Tyler, The Creator")).toBe("Tyler, The Creator");
    expect(cleanArtistName("Unknown Artist")).toBe("Unknown Artist");
    expect(cleanArtistName("")).toBe("");
  });
});

describe("songTitleKey", () => {
  it("gives the same song key for provider-specific video names", () => {
    const a = songTitleKey("Drake - God's Plan (Official Video)", "Drake");
    const b = songTitleKey("God's Plan (Official Audio)", "Drake");
    const c = songTitleKey("Drake - God's Plan", "Drake - Topic");
    expect(a).toBe("God's Plan");
    expect(b).toBe(a);
    expect(c).toBe(a);
  });
});
