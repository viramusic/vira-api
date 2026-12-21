import type { FastifyReply } from "fastify";

export function startAppleImportStream(reply: FastifyReply) {
  // Hijacking bypasses Fastify's normal header flush, including @fastify/cors.
  for (const [name, value] of Object.entries(reply.getHeaders())) {
    if (value !== undefined) reply.raw.setHeader(name, value);
  }
  reply.hijack();
  reply.raw.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
    "Connection": "keep-alive",
  });
}
