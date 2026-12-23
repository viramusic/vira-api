import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "../config/env.js";
import { z } from "zod";

/** api/public, where `npm run release` puts the installer and latest.json describing it. */
const DIR = path.resolve(
    env.paths.releases ||
        fileURLToPath(new URL("../../public", import.meta.url)),
);
const FILE = /^[\w.-]+\.exe$/;

const releaseSchema = z.object({
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    notes: z.string().default(""),
    date: z.string(),
    file: z.string().regex(FILE),
    signature: z.string().min(1),
});
export type Release = z.infer<typeof releaseSchema>;

export async function latestRelease(): Promise<Release | null> {
    try {
        const release = releaseSchema.parse(
            JSON.parse(await readFile(path.join(DIR, "latest.json"), "utf8")),
        );
        await stat(path.join(DIR, release.file)); // don't offer one that isn't there yet
        return release;
    } catch {
        return null;
    }
}

export function isNewer(version: string, than: string): boolean {
    const a = version.split(".").map(Number);
    const b = than.split(/[.+-]/).slice(0, 3).map(Number);
    for (let i = 0; i < 3; i++)
        if (a[i] !== (b[i] || 0)) return a[i] > (b[i] || 0);
    return false;
}

export async function openRelease(name: string) {
    if (!FILE.test(name)) return null;
    const file = path.join(DIR, name);
    const info = await stat(file).catch(() => null);
    return info?.isFile()
        ? { size: info.size, stream: createReadStream(file) }
        : null;
}
