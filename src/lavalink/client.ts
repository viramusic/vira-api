import WebSocket from "ws";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";

type LavalinkEvent = { op: string; [k: string]: any };

export class LavalinkClient {
    private ws: WebSocket | null = null;
    private sessionId: string | null = null;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private stopped = false;
    private ready = false;
    public info: any = null;

    get isReady() {
        return this.ready && !!this.sessionId;
    }
    get currentSessionId() {
        return this.sessionId;
    }

    private baseHttp() {
        const scheme = env.lavalink.secure ? "https" : "http";
        return `${scheme}://${env.lavalink.host}:${env.lavalink.port}`;
    }
    private baseWs() {
        const scheme = env.lavalink.secure ? "wss" : "ws";
        return `${scheme}://${env.lavalink.host}:${env.lavalink.port}/v4/websocket`;
    }

    async connect(): Promise<void> {
        this.stopped = false;
        await this.openSocket();
    }

    private async openSocket(): Promise<void> {
        if (this.stopped) return;
        try {
            const headers = {
                Authorization: env.lavalink.password,
                "User-Id": "1", // dummy bot/user id for node connection; real usage can override per request
                "Client-Name": "ViraMusicAPI/1.0",
            };
            const ws = new WebSocket(this.baseWs(), { headers });
            this.ws = ws;

            ws.on("open", () => {
                this.ready = true;
                logger.info(
                    { host: env.lavalink.host, port: env.lavalink.port },
                    "Lavalink websocket connected",
                );
            });

            ws.on("message", (data) => {
                try {
                    const msg = JSON.parse(String(data)) as LavalinkEvent;
                    this.handleMessage(msg);
                } catch (err) {
                    logger.warn({ err }, "Failed to parse Lavalink message");
                }
            });

            ws.on("close", (code, reason) => {
                this.ready = false;
                this.sessionId = null;
                logger.warn(
                    { code, reason: reason.toString() },
                    "Lavalink websocket closed",
                );
                this.scheduleReconnect();
            });

            ws.on("error", (err) => {
                this.ready = false;
                logger.error({ err: err.message }, "Lavalink websocket error");
            });
        } catch (err) {
            logger.error({ err }, "Lavalink connect failed");
            this.scheduleReconnect();
        }
    }

    private handleMessage(msg: LavalinkEvent) {
        if (msg.op === "ready") {
            this.sessionId = msg.sessionId;
            this.ready = true;
            logger.info(
                { sessionId: this.sessionId },
                "Lavalink session ready",
            );
            void this.refreshInfo();
        } else if (msg.op === "stats") {
            // could store stats
        } else if (msg.op === "event") {
            logger.debug(
                { type: msg.type, guildId: msg.guildId },
                "Lavalink event",
            );
        }
    }

    private scheduleReconnect() {
        if (this.stopped || this.reconnectTimer) return;
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            void this.openSocket();
        }, 5000);
    }

    async refreshInfo(): Promise<any> {
        try {
            const res = await fetch(`${this.baseHttp()}/v4/info`, {
                headers: { Authorization: env.lavalink.password },
                signal: AbortSignal.timeout(5_000),
            });
            if (!res.ok) throw new Error(`info ${res.status}`);
            this.info = await res.json();
            return this.info;
        } catch (err) {
            logger.warn(
                { err: err instanceof Error ? err.message : err },
                "Failed to fetch Lavalink info",
            );
            return null;
        }
    }

    async loadTracks(identifier: string): Promise<any> {
        const url = new URL(`${this.baseHttp()}/v4/loadtracks`);
        url.searchParams.set("identifier", identifier);
        const started = Date.now();
        logger.info(
            {
                stage: "lavalink.loadTracks.request",
                identifierType: identifier.split(":")[0] || "raw",
            },
            "Lavalink loadTracks request",
        );
        const res = await fetch(url, {
            headers: { Authorization: env.lavalink.password },
            signal: AbortSignal.timeout(15_000),
        });
        const text = res.ok ? "" : await res.text().catch(() => "");
        if (!res.ok) {
            logger.warn(
                {
                    stage: "lavalink.loadTracks.error",
                    status: res.status,
                    ms: Date.now() - started,
                    body: text.slice(0, 300),
                },
                "Lavalink loadTracks failed",
            );
            throw new Error(
                `loadtracks failed ${res.status}: ${text.slice(0, 200)}`,
            );
        }
        const json = await res.json();
        logger.info(
            {
                stage: "lavalink.loadTracks.ok",
                status: res.status,
                ms: Date.now() - started,
                loadType: json?.loadType ?? null,
            },
            "Lavalink loadTracks response",
        );
        return json;
    }

    async updatePlayer(guildId: string, body: any): Promise<any> {
        if (!this.sessionId) {
            logger.warn(
                { stage: "lavalink.updatePlayer.no_session", guildId },
                "Lavalink updatePlayer blocked: session not ready",
            );
            throw new Error("Lavalink session not ready");
        }
        const started = Date.now();
        const hasTrack = Object.prototype.hasOwnProperty.call(
            body || {},
            "track",
        );
        const encoded = body?.track?.encoded;
        logger.info(
            {
                stage: "lavalink.updatePlayer.request",
                guildId,
                sessionId: this.sessionId,
                hasTrack,
                hasEncodedTrack: Boolean(encoded),
                paused: body?.paused,
                position: body?.position,
                volume: body?.volume,
            },
            "Lavalink updatePlayer request",
        );
        const res = await fetch(
            `${this.baseHttp()}/v4/sessions/${encodeURIComponent(this.sessionId)}/players/${encodeURIComponent(guildId)}`,
            {
                method: "PATCH",
                headers: {
                    Authorization: env.lavalink.password,
                    "Content-Type": "application/json",
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(10_000),
            },
        );
        const text = res.ok ? "" : await res.text().catch(() => "");
        if (!res.ok) {
            logger.warn(
                {
                    stage: "lavalink.updatePlayer.error",
                    guildId,
                    status: res.status,
                    ms: Date.now() - started,
                    body: text.slice(0, 300),
                },
                "Lavalink updatePlayer failed",
            );
            throw new Error(
                `updatePlayer failed ${res.status}: ${text.slice(0, 200)}`,
            );
        }
        const json = await res.json();
        logger.info(
            {
                stage: "lavalink.updatePlayer.ok",
                guildId,
                status: res.status,
                ms: Date.now() - started,
                playing: json?.playing ?? null,
                paused: json?.paused ?? null,
                track: json?.track?.info?.title ?? null,
            },
            "Lavalink updatePlayer response",
        );
        return json;
    }

    async getPlayer(guildId: string): Promise<any> {
        if (!this.sessionId) throw new Error("Lavalink session not ready");
        const res = await fetch(
            `${this.baseHttp()}/v4/sessions/${encodeURIComponent(this.sessionId)}/players/${encodeURIComponent(guildId)}`,
            {
                headers: { Authorization: env.lavalink.password },
                signal: AbortSignal.timeout(5_000),
            },
        );
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`getPlayer failed ${res.status}`);
        return await res.json();
    }

    async destroyPlayer(guildId: string): Promise<void> {
        if (!this.sessionId) return;
        await fetch(
            `${this.baseHttp()}/v4/sessions/${encodeURIComponent(this.sessionId)}/players/${encodeURIComponent(guildId)}`,
            {
                method: "DELETE",
                headers: { Authorization: env.lavalink.password },
                signal: AbortSignal.timeout(5_000),
            },
        ).catch(() => {});
    }

    async health() {
        try {
            const info = await this.refreshInfo();
            return {
                online: Boolean(info) || this.ready,
                sessionReady: this.isReady,
                info: info
                    ? {
                          version: info.version,
                          sourceManagers: info.sourceManagers,
                          plugins: info.plugins,
                      }
                    : null,
            };
        } catch (err) {
            return {
                online: false,
                sessionReady: false,
                detail: err instanceof Error ? err.message : "error",
            };
        }
    }

    async stop() {
        this.stopped = true;
        if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
        if (this.ws) {
            try {
                this.ws.close();
            } catch {}
        }
        this.ws = null;
        this.ready = false;
    }
}

export const lavalink = new LavalinkClient();
