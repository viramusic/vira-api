import { describe, expect, it, vi } from "vitest";
vi.mock("../src/config/env.js", () => ({ env: { apiSecret: "s", email: { resendKey: "k", from: "Vira <a@b.c>" }, publicUrl: "https://api.test" } }));
vi.mock("../src/config/logger.js", () => ({ logger: { warn: vi.fn() } }));
import { linkToken, sendVerification, tokenMatches, tokenUserId, verifyToken } from "../src/services/emailService.js";
import { inboxFor, isPopularEmail } from "../src/services/emailAddress.js";

const sam = { id: "cmb1x2y3z4a5b6c7d8e9f0g1h", email: "sam@gmail.com", passwordHash: "h1" };

describe("email links", () => {
  it("work only for the same account, address and password, for a day", () => {
    const token = verifyToken(sam);
    expect(tokenUserId(token)).toBe(sam.id);
    expect(tokenMatches(token, sam)).toBe(true);
    expect(tokenMatches(token, { ...sam, passwordHash: "h2" })).toBe(false);
    expect(tokenMatches(token, { ...sam, email: "x@gmail.com" })).toBe(false);
    expect(tokenMatches(token.replace(/\.\d+\./, ".9999999999."), sam)).toBe(false);
    vi.useFakeTimers({ now: Date.now() + 25 * 3600_000 });
    expect(tokenMatches(token, sam)).toBe(false);
    vi.useRealTimers();
    for (const bad of ["", "a.b.c", `${token}x`]) expect(tokenUserId(bad)).toBeNull();
  });

  it("can't be used to flood an inbox", async () => {
    vi.useFakeTimers();
    const post = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}"));
    expect((await sendVerification(sam)).sent).toBe(true);
    expect(await sendVerification(sam)).toMatchObject({ reason: "wait" });
    for (let i = 0; i < 8; i++) { vi.advanceTimersByTime(61_000); await sendVerification(sam); }
    expect(post).toHaveBeenCalledTimes(6);
    expect(await sendVerification(sam)).toMatchObject({ reason: "limit" });
    post.mockRestore();
    vi.useRealTimers();
  });
});

it("knows the popular providers and where their inbox is", async () => {
  expect(["a@gmail.com", "A@Outlook.com", "a@proton.me"].every(isPopularEmail)).toBe(true);
  expect(["a@gmail.com.evil.test", "a@notgmail.com", "gmail.com@x.test"].some(isPopularEmail)).toBe(false);
  expect(await inboxFor("a@hotmail.com")).toEqual({ name: "Outlook", url: "https://outlook.live.com/mail/" });
});

it("keeps reset links apart from confirm links, and for one hour and one password", () => {
  const reset = linkToken(sam, "reset");
  expect(tokenMatches(reset, sam, "reset")).toBe(true);
  expect(tokenMatches(reset, sam)).toBe(false);
  expect(tokenMatches(verifyToken(sam), sam, "reset")).toBe(false);
  expect(tokenMatches(reset, { ...sam, passwordHash: "h2" }, "reset")).toBe(false);
  vi.useFakeTimers({ now: Date.now() + 61 * 60_000 });
  expect(tokenMatches(reset, sam, "reset")).toBe(false);
  vi.useRealTimers();
});
