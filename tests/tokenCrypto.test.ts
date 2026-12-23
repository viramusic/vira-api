import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
    env: {
        oauthTokenEncryptionKey: "",
        apiSecret: "",
    },
}));

vi.mock("../src/config/env.js", () => ({ env: m.env }));
vi.mock("../src/config/logger.js", () => ({
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
}));

import { decryptToken, encryptToken } from "../src/services/tokenCrypto.js";

describe("OAuth token encryption", () => {
    beforeEach(() => {
        m.env.oauthTokenEncryptionKey = "k".repeat(32);
        m.env.apiSecret = "";
    });

    it("encrypts and decrypts without exposing plaintext", () => {
        const encrypted = encryptToken("access-token-value");
        expect(encrypted).toMatch(/^enc:v1:/);
        expect(encrypted).not.toContain("access-token-value");
        expect(decryptToken(encrypted)).toBe("access-token-value");
    });

    it("falls back to API_SECRET and refuses to decrypt with the wrong key", () => {
        m.env.oauthTokenEncryptionKey = "";
        m.env.apiSecret = "s".repeat(32);
        const encrypted = encryptToken("refresh-token")!;
        expect(decryptToken(encrypted)).toBe("refresh-token");

        m.env.apiSecret = "x".repeat(32);
        expect(decryptToken(encrypted)).toBeNull();
    });

    it("does not store tokens in plaintext when no key is configured", () => {
        m.env.oauthTokenEncryptionKey = "";
        m.env.apiSecret = "";
        expect(encryptToken("secret-token")).toBeNull();
        expect(decryptToken("legacy-plaintext")).toBe("legacy-plaintext");
    });
});
