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
    ["GET", "/v1/health"],
    ["GET", "/v1/auth/verify"],
    ["POST", "/v1/auth/verify"],
    ["POST", "/v1/auth/verify/resend"],
    ["GET", "/v1/auth/inbox"],
    ["POST", "/v1/auth/forgot"],
    ["POST", "/v1/auth/reset"],
    ["PUT", "/v1/me/password"],
    ["GET", "/v1/auth/oauth/:provider/start"],
    ["GET", "/v1/oauth/:provider/callback"],
    ["GET", "/v1/lyrics"],
    ["GET", "/api/search/tracks"],
    ["GET", "/api/tracks/trending"],
    ["POST", "/api/import/apple-music"],
    ["POST", "/api/import/apple-music/create"],
    ["GET", "/email/header.png"],
    ["POST", "/hooks/github"],
] as const)("%s %s is served", (method, url) => {
    expect(app.hasRoute({ method, url })).toBe(true);
});
