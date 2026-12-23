import crypto from "node:crypto";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";

const PREFIX = "enc:v1:";
let warnedNoKey = false;

function encryptionKey(): Buffer | null {
    const secret = env.oauthTokenEncryptionKey || env.apiSecret;
    if (!secret) return null;
    return crypto
        .createHash("sha256")
        .update(`vira oauth token ${secret}`)
        .digest();
}

/** Encrypts an OAuth token for storage. Returns null (never plaintext) when no encryption key is configured. */
export function encryptToken(value: string | null | undefined): string | null {
    if (!value) return null;
    const key = encryptionKey();
    if (!key) {
        if (!warnedNoKey) {
            warnedNoKey = true;
            logger.warn(
                "OAuth tokens will not be stored: set OAUTH_TOKEN_ENCRYPTION_KEY or API_SECRET",
            );
        }
        return null;
    }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([
        cipher.update(value, "utf8"),
        cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return `${PREFIX}${iv.toString("base64url")}.${tag.toString("base64url")}.${ciphertext.toString("base64url")}`;
}

/** Decrypts a stored token. Legacy plaintext rows (written before encryption) are returned as-is. */
export function decryptToken(value: string | null | undefined): string | null {
    if (!value) return null;
    if (!value.startsWith(PREFIX)) return value;
    const key = encryptionKey();
    if (!key) return null;
    const parts = value.slice(PREFIX.length).split(".");
    if (parts.length !== 3) return null;
    try {
        const [ivText, tagText, dataText] = parts;
        const decipher = crypto.createDecipheriv(
            "aes-256-gcm",
            key,
            Buffer.from(ivText, "base64url"),
        );
        decipher.setAuthTag(Buffer.from(tagText, "base64url"));
        const plain = Buffer.concat([
            decipher.update(Buffer.from(dataText, "base64url")),
            decipher.final(),
        ]);
        return plain.toString("utf8");
    } catch {
        return null;
    }
}

export const isEncryptedToken = (value: string | null | undefined) =>
    Boolean(value?.startsWith(PREFIX));
