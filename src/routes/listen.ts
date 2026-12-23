import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AuthedRequest } from "../middleware/auth.js";
import { trackSchema } from "../services/myMixesService.js";
import {
    CODE,
    endRoom,
    isHostCode,
    joinRoom,
    openRoom,
    peekRoom,
    requestSongs,
    updateRoom,
    type RoomEvent,
} from "../services/listenService.js";

/** Turns a request into a live feed of server-sent events. `closed` runs when the other side goes away. */
export function openStream(
    req: FastifyRequest,
    reply: FastifyReply,
    closed: () => void,
) {
    for (const [name, value] of Object.entries(reply.getHeaders())) {
        if (value !== undefined) reply.raw.setHeader(name, value);
    }
    reply.hijack();
    reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive",
    });
    // Proxies drop quiet connections; a comment every 25 seconds keeps it open.
    const ping = setInterval(() => reply.raw.write(": ping\n\n"), 25_000);
    req.raw.on("close", () => {
        clearInterval(ping);
        closed();
    });
    return {
        send: (data: unknown) =>
            void reply.raw.write(`data: ${JSON.stringify(data)}\n\n`),
        end: () => void reply.raw.end(),
    };
}

const track = z
    .record(z.unknown())
    .refine((t) => JSON.stringify(t).length <= 4000, "Track too big")
    .nullable();
const stateSchema = z.object({
    track,
    next: track.optional().default(null),
    upcoming: z
        .array(track)
        .max(20)
        .optional()
        .default([])
        .transform((list) => list.filter((t) => t !== null)),
    open: z.boolean().optional().default(false), // apps before 0.4.9 can't take songs
    position: z.number().min(0).max(86_400),
    at: z.number(),
    isPlaying: z.boolean(),
    moving: z.boolean(),
});

export function registerListenRoutes(
    app: FastifyInstance<any, any, any, any>,
    requireUser: (req: AuthedRequest, reply: FastifyReply) => Promise<unknown>,
) {
    const missing = (reply: FastifyReply) =>
        reply
            .code(404)
            .send({
                error: {
                    code: "NOT_FOUND",
                    message: "That listening room has ended.",
                },
            });
    const perMinute = (max: number) => ({
        config: { rateLimit: { max, timeWindow: "1 minute" } },
    });

    // Every device compares its clock with this one, so "1:03 at noon" means the same moment for all of them.
    app.get("/api/v1/listen/clock", perMinute(60), async (_req, reply) =>
        reply.header("Cache-Control", "no-store").send({ now: Date.now() }),
    );

    app.post("/api/v1/listen", perMinute(10), async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        return { code: openRoom(r.user!) };
    });

    app.put("/api/v1/listen/:code", perMinute(150), async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const body = stateSchema.safeParse(req.body);
        if (!body.success)
            return reply
                .code(400)
                .send({
                    error: {
                        code: "BAD_REQUEST",
                        message: "That can't be shared in a room",
                    },
                });
        const now = Date.now();
        const at = Math.abs(body.data.at - now) < 10_000 ? body.data.at : now; // a clock that's far off is no use
        if (
            !updateRoom(r.user!, (req.params as { code: string }).code, {
                ...body.data,
                at,
            })
        )
            return missing(reply);
        return { ok: true };
    });

    // A guest adds songs to the host's queue.
    app.post(
        "/api/v1/listen/:code/queue",
        perMinute(20),
        async (req, reply) => {
            const r = req as AuthedRequest;
            await requireUser(r, reply);
            if (reply.sent) return;
            const body = z
                .object({ tracks: z.array(trackSchema).min(1).max(10) })
                .safeParse(req.body);
            if (
                !body.success ||
                body.data.tracks.some((t) => /^local/.test(t.id))
            ) {
                return reply
                    .code(400)
                    .send({
                        error: {
                            code: "BAD_REQUEST",
                            message: "That song can't be added to a room.",
                        },
                    });
            }
            const result = requestSongs(
                r.user!.id,
                (req.params as { code: string }).code,
                body.data.tracks,
            );
            if (result === "missing") return missing(reply);
            if (result === "closed")
                return reply
                    .code(403)
                    .send({
                        error: {
                            code: "QUEUE_CLOSED",
                            message: "The host has turned off adding songs.",
                        },
                    });
            if (result === "away")
                return reply
                    .code(409)
                    .send({
                        error: {
                            code: "HOST_AWAY",
                            message:
                                "The host can't take songs right now. They may need to update Vira.",
                        },
                    });
            return { ok: true };
        },
    );

    app.delete("/api/v1/listen/:code", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        endRoom((req.params as { code: string }).code, r.user!.id);
        return { ok: true };
    });

    app.get(
        "/api/v1/listen/:code/stream",
        perMinute(30),
        async (req, reply) => {
            const r = req as AuthedRequest;
            await requireUser(r, reply);
            if (reply.sent) return;
            const { code } = req.params as { code: string };
            // Two devices on one account take turns playing, so they can't both be in the room.
            if (
                (req.query as { as?: string }).as === "guest" &&
                isHostCode(code, r.user!.id)
            ) {
                return reply
                    .code(409)
                    .send({
                        error: {
                            code: "OWN_ROOM",
                            message:
                                "That's your own room. Send the link to a friend.",
                        },
                    });
            }
            const early: RoomEvent[] = [];
            let live: ReturnType<typeof openStream> | null = null;
            const joined = joinRoom(
                r.user!,
                code,
                (e) => {
                    if (!live) return void early.push(e);
                    live.send(e);
                    if ("ended" in e) live.end();
                },
                (req.query as { requests?: string }).requests === "1",
            );
            if (joined === "missing") return missing(reply);
            if (joined === "full")
                return reply
                    .code(403)
                    .send({
                        error: {
                            code: "ROOM_FULL",
                            message: "That listening room is full.",
                        },
                    });
            live = openStream(req, reply, joined);
            early.forEach(live.send);
        },
    );

    // Anyone with the link can see whose room it is, for the invite and its preview card.
    app.get("/api/v1/share/listen/:code", async (req, reply) => {
        const { code } = req.params as { code: string };
        const room = CODE.test(code) ? peekRoom(code) : null;
        return room
            ? reply.header("Cache-Control", "no-store").send(room)
            : missing(reply);
    });
}
