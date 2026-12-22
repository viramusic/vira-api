import crypto from "node:crypto";

/** Listen together: a host plays, and everyone with the link hears the same song at the same spot.
 *  Rooms are kept in memory: the API runs as one process, and a host puts its room back after a restart. */

export type RoomState = {
  /** null while the host plays something only their device has, such as a local file. */
  track: Record<string, unknown> | null;
  /** The song after this one, so guests can get it ready. */
  next: Record<string, unknown> | null;
  /** What's coming up, for everyone to see. */
  upcoming: Record<string, unknown>[];
  /** Whether guests may add songs. */
  open: boolean;
  /** Seconds into the song at `at` (server time, ms). */
  position: number;
  at: number;
  isPlaying: boolean;
  /** False while the host's song is still loading, so its position isn't moving yet. */
  moving: boolean;
};
export type RoomEvent = { host: string; people: string[]; state: RoomState | null } | { ended: true } | { request: { by: string; tracks: Record<string, unknown>[] } };
/** `takesRequests`: a host whose app knows what to do with a guest's song. Older ones don't. */
type Member = { userId: string; name: string; send: (e: RoomEvent) => void; takesRequests: boolean };
type Room = { code: string; hostId: string; hostName: string; state: RoomState | null; members: Set<Member>; closing: ReturnType<typeof setTimeout> | null };

/** How long a room waits for its host to come back, for example from a reload. */
export const HOST_GRACE_MS = 2 * 60_000;
export const MAX_PEOPLE = 50;
export const CODE = /^[a-z0-9]{16}$/;
const rooms = new Map<string, Room>();

const letters = (b: Buffer, n: number) => [...b.subarray(0, n)].map((x) => (x % 36).toString(36)).join("");
const mark = (random: string, userId: string) => letters(crypto.createHash("sha256").update(`${random}:${userId}`).digest(), 6);

/** Ten random characters, then six that tie the code to its host, so only they can put it back after a restart. */
export function newCode(userId: string) {
  const random = letters(crypto.randomBytes(10), 10);
  return random + mark(random, userId);
}
export const isHostCode = (code: string, userId: string) => CODE.test(code) && mark(code.slice(0, 10), userId) === code.slice(10);

function tell(room: Room, event: RoomEvent) {
  for (const m of room.members) {
    try { m.send(event); } catch { /* a closed stream */ }
  }
}
// The host first, and someone with Vira open twice only once.
const people = (room: Room) => [
  room.hostName,
  ...new Map([...room.members].filter((m) => m.userId !== room.hostId).map((m) => [m.userId, m.name])).values(),
];
const view = (room: Room): RoomEvent => ({ host: room.hostName, people: people(room), state: room.state });

function hostGone(room: Room) {
  if (room.closing) clearTimeout(room.closing);
  room.closing = setTimeout(() => endRoom(room.code, room.hostId), HOST_GRACE_MS);
  room.closing.unref?.();
}

export function openRoom(user: { id: string; username: string }, code = newCode(user.id)): string {
  for (const r of rooms.values()) if (r.hostId === user.id && r.code !== code) endRoom(r.code, user.id); // one room each
  if (!rooms.has(code)) {
    const room: Room = { code, hostId: user.id, hostName: user.username, state: null, members: new Set(), closing: null };
    rooms.set(code, room);
    hostGone(room); // until the host's own stream connects
  }
  return code;
}

/** The host's player changed. Returns false if this person isn't the host. */
export function updateRoom(user: { id: string; username: string }, code: string, state: RoomState): boolean {
  if (!isHostCode(code, user.id)) return false;
  openRoom(user, code);
  const room = rooms.get(code)!;
  room.state = state;
  tell(room, view(room));
  return true;
}

export function endRoom(code: string, userId: string): boolean {
  const room = rooms.get(code);
  if (!room || room.hostId !== userId) return false;
  if (room.closing) clearTimeout(room.closing);
  rooms.delete(code);
  tell(room, { ended: true });
  return true;
}

/** Joins and gets the room as it is now, then every change. Returns how to leave, or why it can't be joined. */
export function joinRoom(user: { id: string; username: string }, code: string, send: (e: RoomEvent) => void, takesRequests = false): (() => void) | "missing" | "full" {
  const room = rooms.get(code);
  if (!room) return "missing";
  if (room.members.size >= MAX_PEOPLE && user.id !== room.hostId) return "full";
  const member: Member = { userId: user.id, name: user.username, send, takesRequests };
  room.members.add(member);
  if (user.id === room.hostId && room.closing) {
    clearTimeout(room.closing);
    room.closing = null;
  }
  tell(room, view(room));
  return () => {
    if (!room.members.delete(member) || rooms.get(code) !== room) return;
    if (user.id === room.hostId && ![...room.members].some((m) => m.userId === user.id)) hostGone(room);
    tell(room, view(room));
  };
}

/** Someone in the room adds songs. They go to the host's app, which owns the queue. */
export function requestSongs(userId: string, code: string, tracks: Record<string, unknown>[]): "ok" | "missing" | "closed" | "away" {
  const room = rooms.get(code);
  const guest = room && [...room.members].find((m) => m.userId === userId);
  if (!room || !guest || userId === room.hostId) return "missing";
  if (room.state && !room.state.open) return "closed";
  // Only the host's newest window, so a song isn't added twice.
  const host = [...room.members].filter((m) => m.userId === room.hostId && m.takesRequests).pop();
  if (!host) return "away";
  try {
    host.send({ request: { by: guest.name, tracks } });
    return "ok";
  } catch {
    return "away";
  }
}

/** For the invite: whose room it is and what's on. */
export function peekRoom(code: string) {
  const room = rooms.get(code);
  if (!room) return null;
  const t = room.state?.track;
  return {
    host: room.hostName,
    people: people(room).length,
    track: t ? { title: String(t.title ?? ""), artist: String(t.artist ?? ""), cover: String(t.cover ?? "") } : null,
  };
}
