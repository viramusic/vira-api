import { afterAll, beforeAll, expect, it } from "vitest";
import { buildServer } from "../src/server.js";

let app: Awaited<ReturnType<typeof buildServer>>;
beforeAll(async () => {
    app = await buildServer();
    await app.ready();
}, 30_000);
afterAll(() => app.close());

// The apps, emails, Google and Discord call these exact addresses. Changing one breaks every installed app.
it.each([
    ["GET", "/api/v1/health"],
    ["GET", "/api/v1/auth/verify"],
    ["POST", "/api/v1/auth/verify"],
    ["POST", "/api/v1/auth/verify/resend"],
    ["GET", "/api/v1/auth/inbox"],
    ["POST", "/api/v1/auth/forgot"],
    ["POST", "/api/v1/auth/reset"],
    ["PUT", "/api/v1/me/password"],
    ["GET", "/api/v1/auth/oauth/:provider/start"],
    ["GET", "/api/v1/auth/oauth/:provider/callback"],
    ["GET", "/api/v1/lyrics"],
] as const)("%s %s is served", (method, url) => {
    expect(app.hasRoute({ method, url })).toBe(true);
});
