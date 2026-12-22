import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_GRACE_MS, endRoom, isHostCode, joinRoom, newCode, openRoom, peekRoom, updateRoom, type RoomEvent } from "../src/services/listenService.js";

const host = { id: "host", username: "Ana" };
const guest = { id: "guest", username: "Ben" };
const state = { track: { id: "1", title: "Song", artist: "A" }, next: null, position: 5, at: Date.now(), isPlaying: true, moving: true };

afterEach(() => vi.useRealTimers());

describe("listening rooms", () => {
  it("gives guests the song on joining, every change, and the end", () => {
    const code = openRoom(host);
    updateRoom(host, code, state);
    const got: RoomEvent[] = [];
    joinRoom(guest, code, (e) => got.push(e));
    expect(got.at(-1)).toMatchObject({ host: "Ana", people: ["Ana", "Ben"], state: { position: 5 } });
    updateRoom(host, code, { ...state, isPlaying: false });
    expect(got.at(-1)).toMatchObject({ state: { isPlaying: false } });
    expect(endRoom(code, guest.id)).toBe(false);
    expect(endRoom(code, host.id)).toBe(true);
    expect(got.at(-1)).toEqual({ ended: true });
    expect(joinRoom(guest, code, () => {})).toBe("missing");
  });

  it("only lets the host control the room or put it back after a restart", () => {
    const code = newCode(host.id);
    expect(isHostCode(code, guest.id)).toBe(false);
    expect(updateRoom(guest, code, state)).toBe(false);
    expect(peekRoom(code)).toBeNull();
    expect(updateRoom(host, code, state)).toBe(true);
    expect(peekRoom(code)?.track?.title).toBe("Song");
    endRoom(code, host.id);
  });

  it("counts a person once, waits for a host who reloads, then closes", () => {
    vi.useFakeTimers();
    const code = openRoom(host);
    const leave = joinRoom(host, code, () => {}) as () => void;
    joinRoom(guest, code, () => {});
    joinRoom(guest, code, () => {});
    expect(peekRoom(code)?.people).toBe(2);
    leave();
    vi.advanceTimersByTime(HOST_GRACE_MS - 1000);
    const again = joinRoom(host, code, () => {}) as () => void;
    vi.advanceTimersByTime(HOST_GRACE_MS * 2);
    expect(peekRoom(code)).not.toBeNull();
    again();
    vi.advanceTimersByTime(HOST_GRACE_MS + 1);
    expect(peekRoom(code)).toBeNull();
  });

  it("ends the host's old room when they open another", () => {
    const first = openRoom(host);
    const second = openRoom(host);
    expect(peekRoom(first)).toBeNull();
    endRoom(second, host.id);
  });
});
