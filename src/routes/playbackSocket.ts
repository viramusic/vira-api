import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { FastifyInstance } from "fastify";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { z } from "zod";
import { logger } from "../config/logger.js";
import { apiPath } from "../http/prefixes.js";
import { getUserBySessionToken } from "../services/authService.js";
import {
    deviceGone,
    getLastPlayback,
    getNowPlaying,
    playbackReport,
    reportNowPlaying,
    saveLastPlayback,
    watchNowPlaying,
} from "../services/nowPlayingService.js";

export const PLAYBACK_SOCKET = apiPath("/me/playback");
const HELLO_MS = 10_000;
const PING_MS = 25_000; // also keeps proxies from dropping a quiet connection
const RECHECK_MS = 5 * 60_000; // is this sign-in still good?
const MAX_PER_USER = 20;
const MAX_WAITING = 500;
const MAX_MESSAGES = 60; // per ten seconds
/** Close codes the app acts on. */
const SIGNED_OUT = 4401;
const TOO_MANY = 4429;

const hello = z.object({
    type: z.literal("hello"),
    token: z.string().min(1).max(500),
});
const report = playbackReport.extend({ type: z.literal("report") });

const parse = (data: RawData): unknown => {
    try {
        return JSON.parse(String(data));
    } catch {
        return null;
    }
};

/**
 * One connection per open app, for keeping a person's devices in step.
 * The app says hello with its sign-in (never in the address, which ends up in logs), then reports what it plays.
 * It hears straight away when another device starts, stops or skips.
 */
export function registerPlaybackSocket(
    app: FastifyInstance<any, any, any, any>,
) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
    const perUser = new Map<string, number>();
    let waiting = 0;

    app.server.on(
        "upgrade",
        (req: IncomingMessage, socket: Duplex, head: Buffer) => {
            if (
                req.url?.split("?")[0] !== PLAYBACK_SOCKET ||
                waiting >= MAX_WAITING
            )
                return void socket.destroy();
            wss.handleUpgrade(req, socket, head, serve);
        },
    );
    app.addHook("preClose", (done: () => void) => {
        for (const ws of wss.clients) ws.terminate();
        wss.close();
        done();
    });

    function serve(ws: WebSocket) {
        waiting++;
        let greeted = false;
        const leaveQueue = () => {
            if (!greeted) {
                greeted = true;
                waiting--;
            }
        };
        const timer = setTimeout(
            () => ws.close(SIGNED_OUT, "No hello"),
            HELLO_MS,
        );
        ws.on("error", () => ws.terminate());
        ws.once("close", () => {
            clearTimeout(timer);
            leaveQueue();
        });
        ws.once("message", (data) => {
            clearTimeout(timer);
            void (async () => {
                const body = hello.safeParse(parse(data));
                const session = body.success
                    ? await getUserBySessionToken(body.data.token)
                    : null;
                leaveQueue();
                if (ws.readyState !== WebSocket.OPEN) return;
                if (!body.success || !session?.user.emailVerified)
                    return ws.close(SIGNED_OUT, "Sign in again");
                await run(ws, session.user.id, body.data.token);
            })().catch((err) => {
                logger.warn({ err }, "Playback socket failed");
                ws.close(1011);
            });
        });
    }

    async function run(ws: WebSocket, userId: string, token: string) {
        const open = perUser.get(userId) ?? 0;
        if (open >= MAX_PER_USER) return ws.close(TOO_MANY, "Too many devices");
        perUser.set(userId, open + 1);
        const send = (message: unknown) => {
            if (ws.readyState === WebSocket.OPEN)
                ws.send(JSON.stringify(message));
        };

        /** The device this connection plays on, while it plays. */
        let playing: string | null = null;
        let alive = true;
        let checked = Date.now();
        let count = 0;
        let since = Date.now();
        const stopWatching = watchNowPlaying(userId, (nowPlaying) =>
            send({ type: "now", nowPlaying }),
        );
        const ping = setInterval(() => {
            if (!alive) return ws.terminate();
            alive = false;
            ws.ping();
            if (Date.now() - checked < RECHECK_MS) return;
            checked = Date.now();
            getUserBySessionToken(token).then(
                (s) => {
                    if (!s) ws.close(SIGNED_OUT, "Signed out");
                },
                () => {},
            );
        }, PING_MS);
        ws.on("pong", () => {
            alive = true;
        });
        ws.on("close", () => {
            clearInterval(ping);
            stopWatching();
            const left = (perUser.get(userId) ?? 1) - 1;
            if (left > 0) perUser.set(userId, left);
            else perUser.delete(userId);
            if (playing) deviceGone(userId, playing);
        });
        ws.on("message", (data) => {
            if (Date.now() - since > 10_000) {
                since = Date.now();
                count = 0;
            }
            if (++count > MAX_MESSAGES)
                return ws.close(TOO_MANY, "Too many messages");
            const body = report.safeParse(parse(data));
            if (!body.success) return;
            const { type: _, start, ...now } = body.data;
            const result = reportNowPlaying(userId, now, start);
            playing = result.active && now.isPlaying ? now.deviceId : null;
            if (result.active)
                void saveLastPlayback(userId, now).catch(() => {});
            send({ type: "reported", ...result });
        });

        const last = await getLastPlayback(userId).catch(() => null);
        send({ type: "ready", nowPlaying: getNowPlaying(userId), last });
    }
}
