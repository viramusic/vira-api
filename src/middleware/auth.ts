import type { FastifyReply, FastifyRequest } from "fastify";
import { getUserBySessionToken, type PublicUser } from "../services/authService.js";

export type AuthedRequest = FastifyRequest & { user?: PublicUser };

export function bearerToken(req: FastifyRequest): string {
  const header = String(req.headers.authorization || "");
  return header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

export async function requireUser(req: AuthedRequest, reply: FastifyReply) {
  const token = bearerToken(req);
  if (!token) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Missing auth token" } });
  const session = await getUserBySessionToken(token);
  if (!session) return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "Invalid or expired session" } });
  if (!session.user.emailVerified) return reply.code(403).send({ error: { code: "EMAIL_NOT_VERIFIED", message: "Confirm your email first. Open the link we sent you." } });
  req.user = session.user;
}

export async function optionalUser(req: AuthedRequest) {
  const token = bearerToken(req);
  if (!token) return;
  const session = await getUserBySessionToken(token);
  if (session?.user.emailVerified) req.user = session.user;
}
