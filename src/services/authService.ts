import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { prisma } from "../db/prisma.js";
import { canGetEmail, isPopularEmail } from "./emailAddress.js";
import { emailOn, sendPasswordNotice, sendVerification, tokenMatches, tokenUserId } from "./emailService.js";

const SESSION_DAYS = 30;

export type PublicUser = {
  id: string;
  email: string;
  username: string;
  profileImage: string | null;
  provider: string;
  createdAt: Date;
  lastLoginAt: Date | null;
  /** False until they open the link in the email. Such an account can't be used yet. */
  emailVerified: boolean;
  /** False for people who only ever signed in with Google or Discord. */
  hasPassword: boolean;
};

const isVerified = (u: { emailVerifiedAt: Date | null }) => Boolean(u.emailVerifiedAt) || !emailOn();

function toPublicUser(u: any): PublicUser {
  return {
    id: u.id,
    email: u.email,
    username: u.username,
    profileImage: u.profileImage ?? null,
    provider: u.provider,
    createdAt: u.createdAt,
    lastLoginAt: u.lastLoginAt ?? null,
    emailVerified: isVerified(u),
    hasPassword: Boolean(u.passwordHash),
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
  if (existing && isVerified(existing)) throw Object.assign(new Error("Email already in use"), { statusCode: 409 });
  if (!(await canGetEmail(email))) throw Object.assign(new Error("That address can't get email. Check it for typos."), { statusCode: 400 });
  // Nobody proved the earlier sign-up was theirs, so it doesn't keep the address.
  if (existing) await removeUnverified(existing.id);
  const passwordHash = await bcrypt.hash(input.password, 12);
  const username = (input.username?.trim() || email.split("@")[0] || "user").slice(0, 40);
  const user = await prisma.user.create({
    data: {
      email,
      username,
      passwordHash,
      provider: "email",
      lastLoginAt: new Date(),
      emailVerifiedAt: emailOn() ? null : new Date(),
      settings: { create: {} },
    },
  });
  if (!isVerified(user)) await sendVerification(user);
  const session = await createSession(user.id);
  return { user: toPublicUser(user), ...session };
}

async function removeUnverified(userId: string) {
  await prisma.user.deleteMany({ where: { id: userId, emailVerifiedAt: null } });
  for (const [hash, hit] of sessionCache) if (hit.user.id === userId) sessionCache.delete(hash);
}

/** Sends the confirmation link again. */
export async function resendVerification(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  return user && !isVerified(user) ? sendVerification(user) : null;
}

/** Checks a link from an email, without using it. Returns the address, or null if it doesn't work any more. */
export async function checkVerifyLink(token: string): Promise<{ id: string; email: string } | null> {
  const id = tokenUserId(token);
  const user = id && (await prisma.user.findUnique({ where: { id } }));
  return user && tokenMatches(token, user) ? { id: user.id, email: user.email } : null;
}

export async function confirmEmail(token: string): Promise<string | null> {
  const found = await checkVerifyLink(token);
  if (!found) return null;
  await prisma.user.updateMany({ where: { id: found.id, emailVerifiedAt: null }, data: { emailVerifiedAt: new Date() } });
  updateCachedUser(found.id, { emailVerified: true });
  return found.email;
}

/** Adds a password, or changes it. The other devices are signed out. */
export async function setPassword(userId: string, input: { current?: string; password: string }, token: string) {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
  if (user.passwordHash && !(input.current && (await bcrypt.compare(input.current, user.passwordHash)))) {
    throw Object.assign(new Error("Your current password isn't right."), { statusCode: 403 });
  }
  await prisma.user.update({ where: { id: userId }, data: { passwordHash: await bcrypt.hash(input.password, 12) } });
  const tokenHash = hashToken(token);
  await prisma.session.deleteMany({ where: { userId, tokenHash: { not: tokenHash } } });
  for (const [hash, hit] of sessionCache) if (hit.user.id === userId && hash !== tokenHash) sessionCache.delete(hash);
  updateCachedUser(userId, { hasPassword: true });
  void sendPasswordNotice(user.email, !user.passwordHash);
}

export async function loginEmail(input: { email: string; password: string }) {
  const email = input.email.trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || !user.passwordHash) throw Object.assign(new Error("Invalid email or password"), { statusCode: 401 });
  const ok = await bcrypt.compare(input.password, user.passwordHash);
  if (!ok) throw Object.assign(new Error("Invalid email or password"), { statusCode: 401 });
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  if (!isVerified(user)) await sendVerification(user);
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
  | { status: "signed_in"; token: string; verified: boolean }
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
    if (!isVerified(account.user)) await sendVerification(account.user);
    return { status: "signed_in", token: (await createSession(account.userId)).token, verified: isVerified(account.user) };
  }

  const provider = profile.provider === "google" ? "Google" : "Discord";
  // Anyone can type in someone else's address, so an unverified one proves nothing.
  if (!profile.emailVerified) {
    throw new Error(`Verify your email address with ${provider} first, then try again.`);
  }

  let existing = await prisma.user.findUnique({ where: { email } });
  if (existing && !isVerified(existing)) {
    await removeUnverified(existing.id); // an earlier sign-up that nobody confirmed
    existing = null;
  }
  if (existing?.passwordHash) return { status: "link_required", userId: existing.id, email };

  // For other addresses we check for ourselves.
  const trusted = !emailOn() || isPopularEmail(email);
  if (existing && !trusted) {
    const other = existing.provider === "google" ? "Google" : "Discord";
    throw new Error(`This email already has a Vira account. Sign in with ${other}, set a password in Account settings, then sign in with ${provider} to link it.`);
  }

  // An account without a password was made with the other provider, for this same verified email.
  const user = existing ?? await prisma.user.create({
    data: {
      email,
      username: (profile.username?.trim() || email.split("@")[0] || "user").slice(0, 40),
      profileImage: profile.profileImage ?? null,
      provider: profile.provider,
      providerId: profile.providerAccountId,
      lastLoginAt: new Date(),
      emailVerifiedAt: trusted ? new Date() : null,
      settings: { create: {} },
    },
  });
  await prisma.account.create({ data: accountData(profile, user.id) });
  if (!isVerified(user)) await sendVerification(user);
  return { status: "signed_in", token: (await createSession(user.id)).token, verified: isVerified(user) };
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
