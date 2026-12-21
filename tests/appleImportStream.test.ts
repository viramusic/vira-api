import Fastify from "fastify";
import cors from "@fastify/cors";
import { expect, it } from "vitest";
import { startAppleImportStream } from "../src/appleImportStream.js";

it("preserves the configured origin policy on streamed import responses", async () => {
  const app = Fastify();
  const allowed = "https://open.vira.wtf";
  await app.register(cors, { origin: [allowed] });
  app.post("/import", async (_, reply) => {
    startAppleImportStream(reply);
    reply.raw.end('{"type":"start"}\n');
  });
  try {
    for (const origin of [allowed, "https://other.example"]) {
      const res = await app.inject({ method: "POST", url: "/import", headers: { origin } });
      expect(res.statusCode).toBe(200);
      expect(res.headers["access-control-allow-origin"]).toBe(origin === allowed ? allowed : undefined);
      expect(res.headers.vary).toContain("Origin");
      expect(res.headers["content-type"]).toContain("application/x-ndjson");
      expect(res.body).toBe('{"type":"start"}\n');
    }
  } finally {
    await app.close();
  }
});
