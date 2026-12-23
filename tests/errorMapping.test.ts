import { describe, expect, it } from "vitest";
import {
    HttpError,
    errorResponse,
    safeClientMessage,
} from "../src/http/errors.js";
import {
    cleanUsername,
    normalizeUsernameKey,
} from "../src/services/username.js";

describe("error mapping", () => {
    it("maps known Prisma conflicts and missing rows", () => {
        expect(errorResponse({ code: "P2002", message: "unique failed" })).toMatchObject({
            status: 409,
            code: "CONFLICT",
            log: false,
        });
        expect(errorResponse({ code: "P2025", message: "row missing" })).toMatchObject({
            status: 404,
            code: "NOT_FOUND",
            log: false,
        });
        expect(errorResponse({ code: "P2003", message: "foreign key" })).toMatchObject({
            status: 409,
            code: "CONFLICT",
            log: false,
        });
    });

    it("keeps deliberate client errors but hides internal messages", () => {
        expect(errorResponse(new HttpError(400, "Bad input", "BAD_REQUEST"))).toMatchObject({
            status: 400,
            code: "BAD_REQUEST",
            message: "Bad input",
            log: false,
        });
        expect(errorResponse(new Error("connection string secret"))).toMatchObject({
            status: 500,
            code: "INTERNAL_ERROR",
            message: "Internal server error",
            log: true,
        });
    });

    it("only treats plain, safe Error messages as client-facing", () => {
        expect(safeClientMessage(new Error("That link is not allowed."))).toBe(
            "That link is not allowed.",
        );
        expect(safeClientMessage(new HttpError(404, "Missing"))).toBeNull();
        expect(safeClientMessage(Object.assign(new Error("Fetch failed"), { code: "X" }))).toBeNull();
        expect(safeClientMessage(new Error("Prisma failed on SELECT"))).toBeNull();
    });
});

describe("usernames", () => {
    it("normalizes uniqueness keys case-insensitively", () => {
        expect(normalizeUsernameKey("  Sam.Smith ")).toBe("sam.smith");
        expect(normalizeUsernameKey("SAM.SMITH")).toBe("sam.smith");
    });

    it("cleans generated usernames to the allowed shape", () => {
        expect(cleanUsername("  <Sam>  Smith! ", "fallback")).toBe("Sam Smith");
        expect(cleanUsername("!!!", "sam")).toBe("sam");
    });
});
