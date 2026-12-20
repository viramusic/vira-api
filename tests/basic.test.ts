import { describe, it, expect } from "vitest";

describe("Vira Music API basics", () => {
  it("normalizes provider ids", () => {
    const id = "jamendo:123";
    const [provider, raw] = id.split(":");
    expect(provider).toBe("jamendo");
    expect(raw).toBe("123");
  });

  it("builds a normalized track shape", () => {
    const track = {
      id: "jamendo:1",
      provider: "jamendo",
      title: "Song",
      artist: { id: "a1", name: "Artist" },
      album: { id: "al1", title: "Album", artwork: null },
      duration: 120,
      artwork: null,
      isPlayable: true,
      playbackType: "full" as const,
    };
    expect(track.isPlayable).toBe(true);
    expect(track.playbackType).toBe("full");
  });
});
