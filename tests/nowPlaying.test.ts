import { afterEach, beforeEach, expect, it, vi } from "vitest";
vi.mock("../src/cache/cache.js", () => ({ cacheGet: vi.fn(), cacheSet: vi.fn() }));
import { getNowPlaying, reportNowPlaying, watchNowPlaying } from "../src/services/nowPlayingService.js";

const at = (position: number, id = "a", deviceId = "desk") => ({ deviceId, deviceName: deviceId, track: { id }, position, isPlaying: true });
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("tells the other devices about news, not about regular check-ins", () => {
  const heard = vi.fn();
  const stop = watchNowPlaying("u1", heard);
  reportNowPlaying("u1", at(0), true);
  expect(heard).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(30_000);
  reportNowPlaying("u1", at(30), false);
  expect(heard).toHaveBeenCalledTimes(1);
  reportNowPlaying("u1", at(120), false); // skipped ahead
  expect(heard).toHaveBeenCalledTimes(2);
  reportNowPlaying("u1", at(0, "b"), false); // next song
  expect(heard).toHaveBeenCalledTimes(3);
  reportNowPlaying("u1", at(0, "b", "phone"), true); // another device
  expect(heard).toHaveBeenCalledTimes(4);
  stop();
});

it("keeps a playing device through a missed check-in, then lets go", () => {
  reportNowPlaying("u2", at(0), true);
  vi.advanceTimersByTime(65_000);
  expect(getNowPlaying("u2")).not.toBeNull();
  vi.advanceTimersByTime(15_000);
  expect(getNowPlaying("u2")).toBeNull();
});
