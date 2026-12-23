import type { FastifyRequest } from "fastify";

export const VIDEO_ID = /^[\w-]{11}$/;

/** YouTube links only play from the address that asked for them. On the user's own PC that's fine;
 *  from a server, the sound has to pass through this API. */
export const servedLocally = (req: FastifyRequest) =>
    /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(req.host);

/** A different address after a failure, so the player loads it again. */
export const onlyOnce = (req: FastifyRequest) =>
    (req.query as { fresh?: string } | undefined)?.fresh === "1"
        ? `?again=${Date.now()}`
        : "";
