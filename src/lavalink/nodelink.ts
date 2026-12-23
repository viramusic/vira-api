import { env } from "../config/env.js";
import { logger } from "../config/logger.js";

/** A NodeLink server, asked before Lavalink. It speaks the same language, but only its song lookups are used. */
const TIMEOUT_MS = 6_000;
/** After it refuses or doesn't answer, songs go straight to Lavalink for this long instead of waiting on it each time. */
const REST_MS = 5 * 60_000;
let restUntil = 0;

export const nodelinkReady = () =>
    Boolean(env.nodelink.url && env.nodelink.password) &&
    Date.now() >= restUntil;

export const nodelink = {
    async loadTracks(identifier: string): Promise<any> {
        try {
            const res = await fetch(
                `${env.nodelink.url}/v4/loadtracks?identifier=${encodeURIComponent(identifier)}`,
                {
                    headers: { Authorization: env.nodelink.password },
                    signal: AbortSignal.timeout(TIMEOUT_MS),
                },
            );
            if (!res.ok) throw new Error(`NodeLink answered ${res.status}`);
            return await res.json();
        } catch (err) {
            restUntil = Date.now() + REST_MS;
            logger.warn(
                {
                    stage: "nodelink.resting",
                    message: err instanceof Error ? err.message : String(err),
                },
                "NodeLink isn't answering, using Lavalink for five minutes",
            );
            throw err;
        }
    },
};
