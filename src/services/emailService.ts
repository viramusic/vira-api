import crypto from "node:crypto";
import { env } from "../config/env.js";
import { apiPath } from "../http/prefixes.js";
import { logger } from "../config/logger.js";
import { passwordEmail, resetEmail, verifyEmail, type Mail } from "../emails/templates.js";

/** Emails go out through Resend. Until its key is set, new accounts don't have to confirm their address. */
export const emailOn = () => Boolean(env.email.resendKey);

type Person = { id: string; email: string; passwordHash: string | null };

/** What a link is for. It is part of the signature, so one kind can't be used as the other. */
export type LinkKind = "verify" | "reset";
const LINK_HOURS: Record<LinkKind, number> = { verify: 24, reset: 1 };
// Without a configured secret, links only work until the next restart instead of being forgeable.
const ephemeralSecret = crypto.randomBytes(32).toString("hex");
let warnedNoSecret = false;
const key = () => {
  const secret = env.emailTokenSecret || env.apiSecret || env.email.resendKey;
  if (!secret && !warnedNoSecret) {
    warnedNoSecret = true;
    logger.warn("Email links use a temporary secret; set EMAIL_TOKEN_SECRET or API_SECRET");
  }
  return crypto
    .createHash("sha256")
    .update(`vira email link ${secret || ephemeralSecret}`)
    .digest();
};
// The password is part of it: if someone else signs up again with this address, the first link stops working.
// It also makes a reset link work only once, because using it changes the password.
const sign = (p: Person, expires: string, kind: LinkKind) =>
  crypto
    .createHmac("sha256", key())
    .update(JSON.stringify([p.id, p.email, p.passwordHash, expires, ...(kind === "verify" ? [] : [kind])]))
    .digest("base64url");

export function linkToken(p: Person, kind: LinkKind): string {
  const expires = String(Math.floor(Date.now() / 1000) + LINK_HOURS[kind] * 3600);
  return `${p.id}.${expires}.${sign(p, expires, kind)}`;
}
export const verifyToken = (p: Person) => linkToken(p, "verify");

/** The account a link is for, not checked yet. */
export const tokenUserId = (token: string) => /^([a-z0-9]{10,40})\.\d{10}\.[\w-]{43}$/.exec(token)?.[1] ?? null;

export function tokenMatches(token: string, p: Person, kind: LinkKind = "verify"): boolean {
  const [, expires = "", signature = ""] = token.split(".");
  if (Number(expires) * 1000 < Date.now()) return false;
  const given = Buffer.from(signature);
  const right = Buffer.from(sign(p, expires, kind));
  return given.length === right.length && crypto.timingSafeEqual(given, right);
}

async function send(to: string, mail: Mail): Promise<boolean> {
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.email.resendKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.email.from, to: [to], ...mail }),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) return true;
    const problem = (await res.json().catch(() => null)) as { name?: string; message?: string } | null;
    logger.warn({ stage: "email.failed", status: res.status, problem: problem?.name }, "Resend didn't accept an email");
  } catch (err) {
    logger.warn({ stage: "email.failed", err: err instanceof Error ? err.message : String(err) }, "Couldn't reach Resend");
  }
  return false;
}

export const RESEND_WAIT_S = 60;
const MAX_PER_DAY = 6;
const DAY_MS = 86_400_000;
/** When each address was last sent each kind of email, so nobody can use Vira to flood someone's inbox. */
const sent = new Map<string, number[]>();

export type SendResult = { sent: true } | { sent: false; reason: "wait" | "limit" | "failed"; wait?: number };

async function sendLink(p: Person, kind: LinkKind, mail: () => Mail): Promise<SendResult> {
  const now = Date.now();
  const id = `${kind}:${p.email.toLowerCase()}`;
  const times = (sent.get(id) ?? []).filter((t) => now - t < DAY_MS);
  const wait = times.length ? Math.ceil((times.at(-1)! + RESEND_WAIT_S * 1000 - now) / 1000) : 0;
  if (wait > 0) return { sent: false, reason: "wait", wait };
  if (times.length >= MAX_PER_DAY) return { sent: false, reason: "limit" };
  if (sent.size > 10_000) for (const [a, t] of sent) if (now - t.at(-1)! > DAY_MS) sent.delete(a);
  sent.set(id, [...times, now]); // counted first, so two requests at once send one email
  if (await send(p.email, mail())) return { sent: true };
  sent.set(id, times); // it never went out, so they can try again at once
  return { sent: false, reason: "failed" };
}

export function sendVerification(p: Person): Promise<SendResult> {
  const link = `${env.publicUrl}${apiPath(`/auth/verify?token=${encodeURIComponent(verifyToken(p))}`)}`;
  return sendLink(p, "verify", () => verifyEmail({ link, email: p.email, hours: LINK_HOURS.verify }));
}

/** The token goes after the #, which browsers don't send to any server. */
export function sendReset(p: Person): Promise<SendResult> {
  const app = (env.appWebUrl || "https://open.vira.wtf").replace(/\/+$/, "");
  const link = `${app}/reset#token=${linkToken(p, "reset")}`;
  return sendLink(p, "reset", () => resetEmail({ link, email: p.email }));
}

/** Tells the owner their password changed, in case it wasn't them. */
export async function sendPasswordNotice(email: string, added: boolean): Promise<void> {
  if (emailOn()) await send(email, passwordEmail({ email, added }));
}
