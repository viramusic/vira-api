import type { FastifyInstance } from "fastify";
import { apiPath } from "../http/prefixes.js";
import { isNewer, latestRelease, openRelease } from "../services/updateService.js";

// App updates. The app only installs files signed with Vira's key, so this just has to hand them over.
export function registerUpdateRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    app.get("/updates/:target/:arch/:version", async (req, reply) => {
        const { target, arch, version } = req.params as {
            target: string;
            arch: string;
            version: string;
        };
        const release =
            target === "windows" && arch === "x86_64"
                ? await latestRelease()
                : null;
        if (!release || !isNewer(release.version, version))
            return reply.code(204).send();
        return {
            version: release.version,
            notes: release.notes,
            pub_date: release.date,
            signature: release.signature,
            url: `${req.protocol}://${req.host}${apiPath(`/updates/download/${release.file}`)}`,
        };
    });

    app.get("/updates/latest", async (_req, reply) => {
        const release = await latestRelease();
        if (!release)
            return reply.code(404).send({
                error: {
                    code: "NOT_FOUND",
                    message: "Nothing is published yet",
                },
            });
        return {
            version: release.version,
            notes: release.notes,
            date: release.date,
            url: apiPath(`/updates/download/${release.file}`),
        };
    });

    app.get("/updates/download/:file", async (req, reply) => {
        const { file } = req.params as { file: string };
        const opened = await openRelease(file);
        if (!opened)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "File not found" },
            });
        return reply
            .header("Content-Length", opened.size)
            .header("Content-Disposition", `attachment; filename="${file}"`)
            .type("application/octet-stream")
            .send(opened.stream);
    });
}
