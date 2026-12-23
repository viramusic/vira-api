import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { env } from "../config/env.js";
import { prisma } from "../db/prisma.js";
import { HttpError } from "../http/errors.js";
import { canGetEmail, isPopularEmail } from "./emailAddress.js";
import { emailOn, sendPasswordNotice, sendReset, sendVerification, tokenMatches, tokenUserId } from "./emailService.js";
import { decryptToken, encryptToken } from "./tokenCrypto.js";
import {
  cleanUsername,
  normalizeUsernameKey,
  USERNAME_HINT,
  USERNAME_TAKEN,
  usernamePattern,
} from "./username.js";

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

function uniqueConflictTargets(err: unknown): string[] {
  const e = err as { code?: unknown; meta?: { target?: unknown } } | null;
  if (e?.code !== "P2002") return [];
  const target = e.meta?.target;
  if (Array.isArray(target)) return target.map(String);
  if (typeof target === "string") return [target];
  return [];
}

const isUsernameTaken = (err: unknown) =>
  uniqueConflictTargets(err).some((t) => /username/i.test(t));

const isEmailTaken = (err: unknown) =>
  uniqueConflictTargets(err).some((t) => /email/i.test(t));

/** Validates a username someone chose themselves. */
export function parseUsername(raw: string): string {
  const name = raw.trim().replace(/\s+/g, " ");
  if (!usernamePattern.test(name)) throw new HttpError(400, USERNAME_HINT, "BAD_REQUEST");
  return name;
}

/** Finds a free username, suffixing -2, -3... when the wanted one is taken. */
export async function availableUsername(raw: string | undefined | null, fallback: string) {
  const base = cleanUsername(raw, fallback);
  for (let i = 0; i < 50; i++) {
    const suffix = i === 0 ? "" : `-${i + 1}`;
    const candidate = i === 0 ? base : `${base.slice(0, 40 - suffix.length).trimEnd()}${suffix}`;
    const taken = await prisma.user.findUnique({
      where: { usernameKey: normalizeUsernameKey(candidate) },
      select: { id: true },
    });
    if (!taken) return candidate;
  }
  // Practically unreachable; fall back to a random suffix.
  return `${base.slice(0, 30)}-${crypto.randomBytes(4).toString("hex")}`;
}

export async function registerEmail(input: { email: string; password: string; username?: string }) {
  const email = input.email.trim().toLowerCase();
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing && isVerified(existing)) throw new HttpError(409, "Email already in use", "CONFLICT");
  if (!(await canGetEmail(email))) throw new HttpError(400, "That address can't get email. Check it for typos.", "BAD_REQUEST");
  // Nobody proved the earlier sign-up was theirs, so it doesn't keep the address.
  if (existing) await removeUnverified(existing.id);
  const passwordHash = await bcrypt.hash(input.password, 12);
  let user;
  if (input.username !== undefined) {
    const username = parseUsername(input.username);
    try {
      user = await prisma.user.create({
        data: {
          email,
          username,
          usernameKey: normalizeUsernameKey(username),
          passwordHash,
          provider: "email",
          lastLoginAt: new Date(),
          emailVerifiedAt: emailOn() ? null : new Date(),
          settings: { create: {} },
        },
      });
    } catch (err) {
      if (isUsernameTaken(err))
        throw new HttpError(409, USERNAME_TAKEN, "USERNAME_TAKEN");
      if (isEmailTaken(err))
        throw new HttpError(409, "Email already in use", "CONFLICT");
      throw err;
    }
  } else {
    // Allocation can race with another sign-up choosing the same name; retry with the next suffix.
    for (let attempt = 0; attempt < 5 && !user; attempt++) {
      const username = await availableUsername(
        undefined,
        email.split("@")[0] || "user",
      );
      try {
        user = await prisma.user.create({
          data: {
            email,
            username,
            usernameKey: normalizeUsernameKey(username),
            passwordHash,
            provider: "email",
            lastLoginAt: new Date(),
            emailVerifiedAt: emailOn() ? null : new Date(),
            settings: { create: {} },
          },
        });
      } catch (err) {
        if (isUsernameTaken(err)) continue;
        if (isEmailTaken(err))
          throw new HttpError(409, "Email already in use", "CONFLICT");
        throw err;
      }
    }
    if (!user)
      throw new HttpError(409, "Couldn't pick a username. Try again.", "CONFLICT");
  }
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
    throw new HttpError(403, "Your current password isn't right.", "WRONG_PASSWORD");
  }
  await prisma.user.update({ where: { id: userId }, data: { passwordHash: await bcrypt.hash(input.password, 12) } });
  const tokenHash = hashToken(token);
  await prisma.session.deleteMany({ where: { userId, tokenHash: { not: tokenHash } } });
  for (const [hash, hit] of sessionCache) if (hit.user.id === userId && hash !== tokenHash) sessionCache.delete(hash);
  updateCachedUser(userId, { hasPassword: true });
  void sendPasswordNotice(user.email, !user.passwordHash);
}

/** Emails a link for choosing a new password. Says nothing about whether the account exists. */
export async function requestReset(rawEmail: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { email: rawEmail.trim().toLowerCase() } });
  if (user) await sendReset(user);
}

async function resetUser(token: string) {
  const id = tokenUserId(token);
  const user = id && (await prisma.user.findUnique({ where: { id } }));
  return user && tokenMatches(token, user, "reset") ? user : null;
}

/** Whose password a reset link is for, or null if it doesn't work any more. */
export async function checkResetLink(token: string): Promise<{ email: string } | null> {
  const user = await resetUser(token);
  return user && { email: user.email };
}

/** Uses a reset link: saves the password, signs out every device, and signs in here. */
export async function resetPassword(token: string, password: string) {
  const user = await resetUser(token);
  if (!user) return null;
  const passwordHash = await bcrypt.hash(password, 12);
  const changed = await prisma.$transaction(async (tx) => {
    // Only while the old password is still there, so two requests at once can't both use the link.
    const { count } = await tx.user.updateMany({
      where: { id: user.id, passwordHash: user.passwordHash },
      data: { passwordHash, lastLoginAt: new Date(), ...(user.emailVerifiedAt ? {} : { emailVerifiedAt: new Date() }) },
    });
    if (!count) return false;
    await tx.session.deleteMany({ where: { userId: user.id } });
    // Nobody had proved this address was theirs, so whoever linked these may be someone else.
    if (!user.emailVerifiedAt) await tx.account.deleteMany({ where: { userId: user.id } });
    return true;
  });
  if (!changed) return null;
  for (const [hash, hit] of sessionCache) if (hit.user.id === user.id) sessionCache.delete(hash);
  void sendPasswordNotice(user.email, !user.passwordHash);
  const session = await createSession(user.id);
  return { user: toPublicUser({ ...user, passwordHash, emailVerifiedAt: user.emailVerifiedAt ?? new Date(), lastLoginAt: new Date() }), ...session };
}

export async function loginEmail(input: { email: string; password: string }) {
  const email = input.email.trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { email } });
  if (!user || !user.passwordHash) throw new HttpError(401, "Invalid email or password", "UNAUTHORIZED");
  const ok = await bcrypt.compare(input.password, user.passwordHash);
  if (!ok) throw new HttpError(401, "Invalid email or password", "UNAUTHORIZED");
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
const SESSION_NEGATIVE_MS = 10_000;
const MAX_CACHED_SESSIONS = 5000;
const sessionCache = new Map<string, { user: PublicUser; sessionId: string; until: number }>();
const invalidSessions = new Map<string, number>();

export async function getUserBySessionToken(token: string) {
  // Session tokens are 48 random bytes as base64url (64 chars). Anything else can't be a real token,
  // so skip the database entirely instead of letting junk bearer values cause lookups.
  if (token.length < 32 || token.length > 200 || !/^[A-Za-z0-9_-]+$/.test(token)) return null;
  const tokenHash = hashToken(token);
  const hit = sessionCache.get(tokenHash);
  if (hit && hit.until > Date.now()) return { user: hit.user, sessionId: hit.sessionId };
  sessionCache.delete(tokenHash);
  const badUntil = invalidSessions.get(tokenHash);
  if (badUntil && badUntil > Date.now()) return null;
  invalidSessions.delete(tokenHash);

  const session = await prisma.session.findUnique({ where: { tokenHash }, include: { user: true } });
  if (!session) {
    // Made-up or signed-out tokens shouldn't cause a database lookup on every request.
    if (invalidSessions.size >= MAX_CACHED_SESSIONS) invalidSessions.clear();
    invalidSessions.set(tokenHash, Date.now() + SESSION_NEGATIVE_MS);
    return null;
  }
  if (session.expiresAt.getTime() < Date.now()) {
    await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
    if (invalidSessions.size >= MAX_CACHED_SESSIONS) invalidSessions.clear();
    invalidSessions.set(tokenHash, Date.now() + SESSION_NEGATIVE_MS);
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
  if (invalidSessions.size >= MAX_CACHED_SESSIONS) invalidSessions.clear();
  invalidSessions.set(tokenHash, Date.now() + SESSION_NEGATIVE_MS);
}

export type OAuthProfile = {
  provider: "google" | "discord";
  providerAccountId: string;
  email: string;
  emailVerified: boolean;
  username?: string;
  profileImage?: string | null;
  accessToken?: string;
  refreshToken?: string | null;
  expiresAt?: Date | null;
  scope?: string | null;
  tokenType?: string | null;
};

export type OAuthResult =
  | { status: "signed_in"; token: string; verified: boolean }
  | { status: "link_required"; userId: string; email: string };

function tokenData(profile: OAuthProfile) {
  const refreshToken = profile.refreshToken ? encryptToken(profile.refreshToken) : undefined;
  return {
    // Tokens are encrypted at rest. Without an encryption key they aren't stored at all.
    accessToken: encryptToken(profile.accessToken ?? null),
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(profile.expiresAt !== undefined ? { expiresAt: profile.expiresAt } : {}),
    ...(profile.scope ? { scope: profile.scope } : {}),
    ...(profile.tokenType ? { tokenType: profile.tokenType } : {}),
  };
}

function accountData(profile: OAuthProfile, userId: string) {
  return {
    userId,
    provider: profile.provider,
    providerAccountId: profile.providerAccountId,
    ...tokenData(profile),
  };
}

/** Decrypted provider tokens for an account, for server-side calls that need them. */
export async function getAccountTokens(accountId: string) {
  const account = await prisma.account.findUnique({
    where: { id: accountId },
    select: { id: true, provider: true, providerAccountId: true, accessToken: true, refreshToken: true, expiresAt: true, scope: true, tokenType: true },
  });
  if (!account) return null;
  return {
    ...account,
    accessToken: decryptToken(account.accessToken),
    refreshToken: decryptToken(account.refreshToken),
  };
}

const REFRESH_SKEW_MS = 60_000;

/**
 * Refreshes an OAuth account's stored access token (Google/Discord) using its refresh token.
 * Returns the decrypted access token and its expiry, or null when refresh isn't possible/configured.
 */
export async function refreshOAuthAccount(accountId: string): Promise<{ accessToken: string; expiresAt: Date | null } | null> {
  const tokens = await getAccountTokens(accountId);
  if (!tokens?.refreshToken) return null;
  const isGoogle = tokens.provider === "google";
  const isDiscord = tokens.provider === "discord";
  if (!isGoogle && !isDiscord) return null;
  const clientId = isGoogle ? env.google.clientId : env.discord.clientId;
  const clientSecret = isGoogle ? env.google.clientSecret : env.discord.clientSecret;
  if (!clientId || !clientSecret) return null;
  const endpoint = isGoogle
    ? "https://oauth2.googleapis.com/token"
    : "https://discord.com/api/oauth2/token";
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof json.access_token !== "string") return null;
    const seconds = Number(json.expires_in);
    const expiresAt = Number.isFinite(seconds) && seconds > 0 ? new Date(Date.now() + seconds * 1000) : null;
    const update: Record<string, unknown> = {
      accessToken: encryptToken(json.access_token),
      ...(expiresAt ? { expiresAt } : {}),
    };
    if (typeof json.refresh_token === "string") update.refreshToken = encryptToken(json.refresh_token);
    await prisma.account.update({ where: { id: accountId }, data: update });
    return { accessToken: json.access_token, expiresAt };
  } catch {
    return null;
  }
}

/** Returns a usable decrypted access token, refreshing it shortly before expiry. */
export async function getValidAccountToken(accountId: string): Promise<string | null> {
  const account = await prisma.account.findUnique({
    where: { id: accountId },
    select: { accessToken: true, refreshToken: true, expiresAt: true },
  });
  if (!account) return null;
  const token = decryptToken(account.accessToken);
  const expired =
    Boolean(account.expiresAt) &&
    account.expiresAt!.getTime() <= Date.now();
  const expiring =
    Boolean(account.expiresAt) &&
    account.expiresAt!.getTime() <= Date.now() + REFRESH_SKEW_MS;
  if (token && !expiring) return token;
  if (account.refreshToken) {
    const refreshed = await refreshOAuthAccount(accountId);
    if (refreshed) return refreshed.accessToken;
  }
  return token && !expired ? token : null;
}

/** Sign in with a Google or Discord profile. An email that belongs to a password account must be linked first. */
export async function signInOAuth(profile: OAuthProfile): Promise<OAuthResult> {
  const email = profile.email.trim().toLowerCase();
  const account = await prisma.account.findUnique({
    where: { provider_providerAccountId: { provider: profile.provider, providerAccountId: profile.providerAccountId } },
    include: { user: true },
  });
  if (account) {
    await prisma.account.update({ where: { id: account.id }, data: tokenData(profile) });
    await prisma.user.update({
      where: { id: account.userId },
      data: {
        lastLoginAt: new Date(),
        // Only Google's or Discord's own picture is kept up to date. One the person uploaded, or removed, stays that way.
        ...(profile.profileImage && account.user.profileImage?.startsWith("https://") ? { profileImage: profile.profileImage } : {}),
      },
    });
    if (!isVerified(account.user)) await sendVerification(account.user);
    return { status: "signed_in", token: (await createSession(account.userId)).token, verified: isVerified(account.user) };
  }

  const provider = profile.provider === "google" ? "Google" : "Discord";
  // Anyone can type in someone else's address, so an unverified one proves nothing.
  if (!profile.emailVerified) {
    throw new HttpError(400, `Verify your email address with ${provider} first, then try again.`, "BAD_REQUEST");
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
    throw new HttpError(409, `This email already has a Vira account. Sign in with ${other}, set a password in Account settings, then sign in with ${provider} to link it.`, "CONFLICT");
  }

  // An account without a password was made with the other provider, for this same verified email.
  let user = existing;
  if (!user) {
    for (let attempt = 0; attempt < 5 && !user; attempt++) {
      const username = await availableUsername(
        profile.username,
        email.split("@")[0] || "user",
      );
      try {
        user = await prisma.user.create({
          data: {
            email,
            username,
            usernameKey: normalizeUsernameKey(username),
            profileImage: profile.profileImage ?? null,
            provider: profile.provider,
            providerId: profile.providerAccountId,
            lastLoginAt: new Date(),
            emailVerifiedAt: trusted ? new Date() : null,
            settings: { create: {} },
          },
        });
      } catch (err) {
        if (isUsernameTaken(err)) continue;
        if (isEmailTaken(err)) {
          const raced = await prisma.user.findUnique({ where: { email } });
          if (raced && !raced.passwordHash) {
            user = raced;
            break;
          }
          throw new HttpError(
            409,
            "This email already has a Vira account. Sign in with the other provider first.",
            "CONFLICT",
          );
        }
        throw err;
      }
    }
    if (!user)
      throw new HttpError(409, "Couldn't create the account. Try again.", "CONFLICT");
  }
  // A concurrent callback may have linked the same provider account already.
  await prisma.account.upsert({
    where: {
      provider_providerAccountId: {
        provider: profile.provider,
        providerAccountId: profile.providerAccountId,
      },
    },
    update: tokenData(profile),
    create: accountData(profile, user.id),
  });
  if (!isVerified(user)) await sendVerification(user);
  return { status: "signed_in", token: (await createSession(user.id)).token, verified: isVerified(user) };
}

/** Connect the profile to an existing account. Returns null if the password is wrong. */
export async function linkOAuthAccount(profile: OAuthProfile, userId: string, password: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user?.passwordHash || !(await bcrypt.compare(password, user.passwordHash))) return null;
  try {
    await prisma.account.create({ data: accountData(profile, user.id) });
  } catch (err) {
    if ((err as { code?: string } | null)?.code === "P2002")
      throw new HttpError(409, "This sign-in is already linked to a Vira account.", "CONFLICT");
    throw err;
  }
  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { lastLoginAt: new Date(), profileImage: user.profileImage ?? profile.profileImage ?? null },
  });
  const session = await createSession(user.id);
  return { user: toPublicUser(updated), ...session };
}
