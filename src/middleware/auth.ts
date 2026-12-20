import type { FastifyReply, FastifyRequest } from "fastify";
import { getUserBySessionToken } from "../services/authService.js";

export type AuthedRequest = FastifyRequest & { user?: { id: string; email: string; username: string; profileImage: string | null; provider: string } };

export async function requireUser(req: AuthedRequest, reply: FastifyReply) {
  const header = String(req.headers.authorization || "");
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Missing auth token" } });
  const session = await getUserBySessionToken(token);
  if (!session) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Invalid or expired session" } });
  req.user = session.user;
}

export async function optionalUser(req: AuthedRequest) {
  const header = String(req.headers.authorization || "");
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return;
  const session = await getUserBySessionToken(token);
  if (session) req.user = session.user;
}
