import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { prisma } from "../db/prisma.js";

const SESSION_DAYS = 30;

export type PublicUser = {
  id: string;
  email: string;
  username: string;
  profileImage: string | null;
  provider: string;
  createdAt: Date;
  lastLoginAt: Date | null;
};

function toPublicUser(u: any): PublicUser {
  return {
    id: u.id,
    email: u.email,
    username: u.username,
    profileImage: u.profileImage ?? null,
    provider: u.provider,
    createdAt: u.createdAt,
    lastLoginAt: u.lastLoginAt ?? null,
  };
}

function hashToken(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function makeToken() {
  return crypto.randomBytes(48).toString("base64url");
}

export async function registerEmail(input: { email: string; password: string; username?: string }) {
  const email = input.email.trim().toLowerCase();
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) throw Object.assign(new Error("Email already in use"), { statusCode: 409 });
  const passwordHash = await bcrypt.hash(input.password, 12);
  const username = (input.username?.trim() || email.split("@")[0] || "user").slice(0, 40);
  const user = await prisma.user.create({
    data: {
      email,
      username,
      passwordHash,
      provider: "email",
      lastLoginAt: new Date(),
      settings: { create: {} },
    },
  });
  const session = await createSession(user.id);
  return { user: toPublicUser(user), ...session };
}

export async function loginEmail(input: { email: string; password: string }) {
  const email = input.email.trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || !user.passwordHash) throw Object.assign(new Error("Invalid email or password"), { statusCode: 401 });
  const ok = await bcrypt.compare(input.password, user.passwordHash);
  if (!ok) throw Object.assign(new Error("Invalid email or password"), { statusCode: 401 });
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  const session = await createSession(user.id);
  return { user: toPublicUser({ ...user, lastLoginAt: new Date() }), ...session };
}

export async function createSession(userId: string, meta?: { userAgent?: string; ipHash?: string }) {
  const token = makeToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  await prisma.session.create({ data: { userId, tokenHash, expiresAt, userAgent: meta?.userAgent, ipHash: meta?.ipHash } });
  return { token, expiresAt };
}

const SESSION_CACHE_MS = 60_000;
const MAX_CACHED_SESSIONS = 5000;
const sessionCache = new Map<string, { user: PublicUser; sessionId: string; until: number }>();

export async function getUserBySessionToken(token: string) {
  const tokenHash = hashToken(token);
  const hit = sessionCache.get(tokenHash);
  if (hit && hit.until > Date.now()) return { user: hit.user, sessionId: hit.sessionId };
  sessionCache.delete(tokenHash);

  const session = await prisma.session.findUnique({ where: { tokenHash }, include: { user: true } });
  if (!session) return null;
  if (session.expiresAt.getTime() < Date.now()) {
    await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
    return null;
  }
  // Bookkeeping, so nobody waits for it. Once per cache period is precise enough.
  void prisma.session.update({ where: { id: session.id }, data: { lastUsedAt: new Date() } }).catch(() => {});
  const user = toPublicUser(session.user);
  if (sessionCache.size >= MAX_CACHED_SESSIONS) sessionCache.clear();
  sessionCache.set(tokenHash, { user, sessionId: session.id, until: Math.min(Date.now() + SESSION_CACHE_MS, session.expiresAt.getTime()) });
  return { user, sessionId: session.id };
}

/** Keeps signed-in sessions in step after a profile change, so the next request sees it. */
export function updateCachedUser(userId: string, patch: Partial<PublicUser>) {
  for (const hit of sessionCache.values()) if (hit.user.id === userId) hit.user = { ...hit.user, ...patch };
}

export async function logoutByToken(token: string) {
  const tokenHash = hashToken(token);
  sessionCache.delete(tokenHash);
  await prisma.session.deleteMany({ where: { tokenHash } });
  sessionCache.delete(tokenHash); // in case a request cached it again meanwhile
}

export type OAuthProfile = {
  provider: "google" | "discord";
  providerAccountId: string;
  email: string;
  emailVerified: boolean;
  username?: string;
  profileImage?: string | null;
  accessToken?: string;
};

export type OAuthResult =
  | { status: "signed_in"; token: string }
  | { status: "link_required"; userId: string; email: string };

function accountData(profile: OAuthProfile, userId: string) {
  return {
    userId,
    provider: profile.provider,
    providerAccountId: profile.providerAccountId,
    accessToken: profile.accessToken,
  };
}

/** Sign in with a Google or Discord profile. An email that belongs to a password account must be linked first. */
export async function signInOAuth(profile: OAuthProfile): Promise<OAuthResult> {
  const email = profile.email.trim().toLowerCase();
  const account = await prisma.account.findUnique({
    where: { provider_providerAccountId: { provider: profile.provider, providerAccountId: profile.providerAccountId } },
    include: { user: true },
  });
  if (account) {
    await prisma.account.update({ where: { id: account.id }, data: { accessToken: profile.accessToken } });
    await prisma.user.update({
      where: { id: account.userId },
      data: { lastLoginAt: new Date(), profileImage: profile.profileImage ?? account.user.profileImage },
    });
    return { status: "signed_in", token: (await createSession(account.userId)).token };
  }

  // Anyone can type in someone else's address, so an unverified one proves nothing.
  if (!profile.emailVerified) {
    const name = profile.provider === "google" ? "Google" : "Discord";
    throw new Error(`Verify your email address with ${name} first, then try again.`);
  }

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing?.passwordHash) return { status: "link_required", userId: existing.id, email };

  // An account without a password was made with the other provider, for this same verified email.
  const user = existing ?? await prisma.user.create({
    data: {
      email,
      username: (profile.username?.trim() || email.split("@")[0] || "user").slice(0, 40),
      profileImage: profile.profileImage ?? null,
      provider: profile.provider,
      providerId: profile.providerAccountId,
      lastLoginAt: new Date(),
      settings: { create: {} },
    },
  });
  await prisma.account.create({ data: accountData(profile, user.id) });
  return { status: "signed_in", token: (await createSession(user.id)).token };
}

/** Connect the profile to an existing account. Returns null if the password is wrong. */
export async function linkOAuthAccount(profile: OAuthProfile, userId: string, password: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user?.passwordHash || !(await bcrypt.compare(password, user.passwordHash))) return null;
  await prisma.account.create({ data: accountData(profile, user.id) });
  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: new Date(), profileImage: user.profileImage ?? profile.profileImage ?? null },
  });
  const session = await createSession(user.id);
  return { user: toPublicUser(updated), ...session };
}
