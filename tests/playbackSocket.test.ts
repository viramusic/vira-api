import type { AddressInfo } from "node:net";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { WebSocket } from "ws";

const saved = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../src/cache/cache.js", () => ({ cacheGet: async () => ({ track: { id: "old" }, position: 12 }), cacheSet: saved }));
vi.mock("../src/config/logger.js", () => ({ logger: { warn: vi.fn() } }));
vi.mock("../src/services/authService.js", () => ({
  getUserBySessionToken: async (t: string) => (t.startsWith("ok") ? { user: { id: t, emailVerified: true } } : t === "new" ? { user: { id: "n", emailVerified: false } } : null),
}));
import { PLAYBACK_SOCKET, registerPlaybackSocket } from "../src/routes/playbackSocket.js";

let app: FastifyInstance<any, any, any, any>;
let url = "";
beforeAll(async () => {
  app = Fastify();
  registerPlaybackSocket(app);
  await app.listen({ port: 0, host: "127.0.0.1" });
  url = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterAll(() => app.close());

async function connect(token: string) {
  const ws = new WebSocket(url + PLAYBACK_SOCKET);
  const inbox: any[] = [];
  ws.on("message", (d) => inbox.push(JSON.parse(String(d))));
  const code = new Promise<number>((r) => ws.on("close", r));
  await new Promise((r) => ws.on("open", r));
  ws.send(JSON.stringify({ type: "hello", token }));
  const next = (test: (m: any) => boolean, ms = 1000) => vi.waitFor(() => {
    const i = inbox.findIndex(test);
    if (i < 0) throw new Error(`Nothing matching in ${JSON.stringify(inbox)}`);
    return inbox.splice(i, 1)[0];
  }, { timeout: ms, interval: 5 });
  const play = (deviceId: string, position = 0, more = {}) => ws.send(JSON.stringify({ type: "report", deviceId, deviceName: deviceId, track: { id: "a", duration: 200 }, position, isPlaying: true, start: false, ...more }));
  return { ws, inbox, code, next, play };
}

it("turns away people who aren't signed in, or haven't confirmed their email", async () => {
  expect(await (await connect("bad")).code).toBe(4401);
  expect(await (await connect("new")).code).toBe(4401);
  await expect(new Promise((_, no) => new WebSocket(`${url}/somewhere-else`).on("error", no))).rejects.toThrow();
});

it("pauses the other device at once, and passes on skips", async () => {
  const [desk, phone, stranger] = await Promise.all([connect("ok1"), connect("ok1"), connect("ok2")]);
  expect(await desk.next((m) => m.type === "ready")).toMatchObject({ nowPlaying: null, last: { position: 12 } });
  await Promise.all([phone, stranger].map((d) => d.next((m) => m.type === "ready")));
  desk.play("desk-0001", 5, { start: true });
  await phone.next((m) => m.type === "now" && m.nowPlaying.deviceId === "desk-0001");
  desk.play("desk-0001", 90);
  await phone.next((m) => m.type === "now" && m.nowPlaying.position === 90);
  phone.play("phone-001", 0, { start: true });
  await desk.next((m) => m.type === "now" && m.nowPlaying.deviceId === "phone-001");
  desk.play("desk-0001", 91); // hadn't paused yet
  expect(await desk.next((m) => m.type === "reported" && !m.active)).toMatchObject({ current: { deviceId: "phone-001" } });
  phone.play("phone-001", 3, { isPlaying: false });
  await desk.next((m) => m.type === "now" && m.nowPlaying.isPlaying === false);
  expect(stranger.inbox).toEqual([]);
  for (const d of [desk, phone, stranger]) d.ws.close();
});

it("lets go of a device that closed while playing, but not one that came straight back", async () => {
  const [desk, phone] = await Promise.all([connect("ok3"), connect("ok3")]);
  await Promise.all([desk, phone].map((d) => d.next((m) => m.type === "ready")));
  desk.play("desk-0001", 40, { start: true });
  await phone.next((m) => m.type === "now");
  saved.mockClear();
  desk.ws.terminate();
  await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(1)); // the spot is kept
  const back = await connect("ok3");
  expect((await back.next((m) => m.type === "ready")).nowPlaying.deviceId).toBe("desk-0001");
  back.play("desk-0001", 41);
  await back.next((m) => m.type === "reported");
  await new Promise((r) => setTimeout(r, 6300));
  expect(phone.inbox).toEqual([]);
  back.ws.terminate();
  expect(await phone.next((m) => m.type === "now", 7000)).toEqual({ type: "now", nowPlaying: null });
  phone.ws.close();
}, 20_000);

it("drops a connection that floods it, and ignores nonsense", async () => {
  const d = await connect("ok4");
  await d.next((m) => m.type === "ready");
  d.ws.send("{nope");
  d.ws.send(JSON.stringify({ type: "report", deviceId: "x" }));
  for (let i = 0; i < 80; i++) d.play("desk-0001", i);
  expect(await d.code).toBe(4429);
});
