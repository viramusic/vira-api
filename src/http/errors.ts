import type { FastifyReply, FastifyRequest } from "fastify";

const STATUS_CODES: Record<number, string> = {
    400: "BAD_REQUEST",
    401: "UNAUTHORIZED",
    403: "FORBIDDEN",
    404: "NOT_FOUND",
    405: "METHOD_NOT_ALLOWED",
    409: "CONFLICT",
    410: "GONE",
    413: "PAYLOAD_TOO_LARGE",
    415: "UNSUPPORTED_MEDIA_TYPE",
    429: "RATE_LIMITED",
    502: "BAD_GATEWAY",
    503: "SERVICE_UNAVAILABLE",
};

export function codeForStatus(status: number): string {
    return STATUS_CODES[status] || (status >= 500 ? "INTERNAL_ERROR" : "BAD_REQUEST");
}

export class HttpError extends Error {
    statusCode: number;
    code?: string;

    constructor(statusCode: number, message: string, code?: string) {
        super(message);
        this.name = "HttpError";
        this.statusCode = statusCode;
        this.code = code;
    }
}

export const badRequest = (message: string, code?: string) =>
    new HttpError(400, message, code);
export const forbidden = (message: string, code?: string) =>
    new HttpError(403, message, code);
export const notFound = (message: string, code?: string) =>
    new HttpError(404, message, code);
export const conflict = (message: string, code?: string) =>
    new HttpError(409, message, code);

const isKnownPrismaError = (err: unknown): err is { code: string } =>
    typeof err === "object" &&
    err !== null &&
    typeof (err as { code?: unknown }).code === "string" &&
    /^P\d{4}$/.test((err as { code: string }).code);

/**
 * Maps errors to the API's `{ error: { code, message } }` shape.
 * Known client errors keep their message; 5xx errors log the details and return a generic message.
 */
export function errorResponse(err: unknown): {
    status: number;
    code: string;
    message: string;
    log: boolean;
} {
    if (isKnownPrismaError(err)) {
        switch (err.code) {
            case "P2002":
                return {
                    status: 409,
                    code: "CONFLICT",
                    message: "That already exists.",
                    log: false,
                };
            case "P2025":
                return {
                    status: 404,
                    code: "NOT_FOUND",
                    message: "Not found.",
                    log: false,
                };
            case "P2003":
                return {
                    status: 409,
                    code: "CONFLICT",
                    message: "That references something that doesn't exist.",
                    log: false,
                };
            case "P2000":
                return {
                    status: 400,
                    code: "BAD_REQUEST",
                    message: "Input is too long.",
                    log: false,
                };
            case "P2024":
                return {
                    status: 503,
                    code: "SERVICE_UNAVAILABLE",
                    message: "Service temporarily unavailable.",
                    log: true,
                };
        }
    }

    const statusCode = Number((err as { statusCode?: unknown } | null)?.statusCode);
    const status =
        Number.isInteger(statusCode) && statusCode >= 400 && statusCode < 600
            ? statusCode
            : 500;
    const explicitCode = (err as { code?: unknown } | null)?.code;
    const code =
        typeof explicitCode === "string" && /^[A-Z][A-Z0-9_]*$/.test(explicitCode)
            ? explicitCode
            : codeForStatus(status);
    const message =
        status >= 500
            ? "Internal server error"
            : err instanceof Error && err.message
              ? err.message
              : "Request failed";
    return { status, code, message, log: status >= 500 };
}

export function sendError(
    req: FastifyRequest,
    reply: FastifyReply,
    err: unknown,
) {
    if (reply.sent) return reply;
    const { status, code, message, log } = errorResponse(err);
    if (log) req.log.error({ err }, "Request failed");
    return reply.code(status).send({ error: { code, message } });
}

/** Sends an error response, using `options` for expected upstream failures that shouldn't leak details. */
export function sendRouteError(
    req: FastifyRequest,
    reply: FastifyReply,
    err: unknown,
    options: { status?: number; code?: string; message?: string } = {},
) {
    if (reply.sent) return reply;
    // Client errors and known Prisma conflicts keep their proper status even inside route catches.
    if (isKnownPrismaError(err)) return sendError(req, reply, err);
    const statusCode = Number((err as { statusCode?: unknown } | null)?.statusCode);
    if (
        Number.isInteger(statusCode) &&
        statusCode >= 400 &&
        statusCode < 500
    ) {
        return sendError(req, reply, err);
    }
    const status = options.status ?? 500;
    const code = options.code ?? codeForStatus(status);
    const message =
        options.message ?? (status >= 500 ? "Internal server error" : "Request failed");
    if (status >= 500) req.log.error({ err }, options.message ?? "Route failed");
    return reply.code(status).send({ error: { code, message } });
}

/**
 * A short, deliberate message from a controlled Error (such as an input parser).
 * Returns null for system/Prisma/type errors so routes never echo internal details.
 */
export function safeClientMessage(err: unknown): string | null {
    if (!(err instanceof Error)) return null;
    if (err.name !== "Error" || err.constructor !== Error) return null;
    if ((err as { code?: unknown }).code !== undefined) return null;
    const message = err.message.trim();
    if (
        !message ||
        message.length > 240 ||
        /[\r\n]/.test(message) ||
        /prisma|sql|postgres|stack|econn|enotfound|fetch failed|invalid `|at\s+\w+\s*\(/i.test(
            message,
        )
    )
        return null;
    return message;
}
