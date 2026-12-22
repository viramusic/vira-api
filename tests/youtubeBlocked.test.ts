import { afterEach, describe, expect, it, vi } from "vitest";
import { noteYouTubeAnswer, youtubeBlocked } from "../src/providers/ytDlpWorker.js";
import { resolveYouTubeAudio } from "../src/providers/youtubeStream.js";

const BOT = "ERROR: [youtube] PHVXPLZrEnM: Sign in to confirm you\u2019re not a bot. This helps protect our community.";

afterEach(() => {
  noteYouTubeAnswer(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("YouTube refusing the server", () => {
  it("skips YouTube for a while, then tries again", () => {
    vi.useFakeTimers();
    noteYouTubeAnswer(BOT);
    expect(youtubeBlocked()).toBe(true);
    vi.advanceTimersByTime(15 * 60_000 + 1);
    expect(youtubeBlocked()).toBe(false);
  });
  it("isn't set off by one missing video, and ends when a song works", () => {
    noteYouTubeAnswer("ERROR: [youtube] NZiv_O98GYM: Video unavailable. This video is not available");
    expect(youtubeBlocked()).toBe(false);
    noteYouTubeAnswer(BOT);
    noteYouTubeAnswer(null);
    expect(youtubeBlocked()).toBe(false);
  });
  it("answers at once without asking anyone", async () => {
    const asked = vi.fn();
    vi.stubGlobal("fetch", asked);
    noteYouTubeAnswer(BOT);
    expect(await resolveYouTubeAudio("https://www.youtube.com/watch?v=PHVXPLZrEnM")).toBeNull();
    expect(asked).not.toHaveBeenCalled();
  });
});
