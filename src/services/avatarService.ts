import crypto from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "../config/env.js";
import { apiPath } from "../http/prefixes.js";

/** Profile pictures people upload. Kept on the server's disk, outside git. */
const DIR = path.resolve(
    env.paths.avatars ||
        fileURLToPath(new URL("../../uploads/avatars", import.meta.url)),
);
const NAME = /^[a-z0-9]{8,40}-[a-f0-9]{16}\.(jpg|png|webp)$/;
export const AVATAR_PREFIX = apiPath("/avatars/");
export const MAX_AVATAR_BYTES = 512 * 1024;

const TYPES = {
    jpg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
} as const;

/** Reads the real format from the file's first bytes, so a renamed file can't pass as an image. */
function formatOf(b: Buffer): keyof typeof TYPES | null {
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff)
        return "jpg";
    if (
        b.length > 8 &&
        b
            .subarray(0, 8)
            .equals(
                Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            )
    )
        return "png";
    if (
        b.length > 12 &&
        b.toString("ascii", 0, 4) === "RIFF" &&
        b.toString("ascii", 8, 12) === "WEBP"
    )
        return "webp";
    return null;
}

/** Saves the picture and returns the address to store on the user. Throws a message for the person if it isn't usable. */
export async function saveAvatar(
    userId: string,
    dataUrl: string,
): Promise<string> {
    const m = /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(
        dataUrl,
    );
    if (!m) throw new Error("Use a JPG, PNG or WebP picture");
    const bytes = Buffer.from(m[1], "base64");
    if (bytes.length > MAX_AVATAR_BYTES)
        throw new Error("That picture is too big");
    const ext = formatOf(bytes);
    if (!ext) throw new Error("Use a JPG, PNG or WebP picture");
    await mkdir(DIR, { recursive: true });
    // A new name each time, so apps and caches show the new picture straight away.
    const name = `${userId.toLowerCase().replace(/[^a-z0-9]/g, "")}-${crypto.randomBytes(8).toString("hex")}.${ext}`;
    await writeFile(path.join(DIR, name), bytes);
    return AVATAR_PREFIX + name;
}

/** Deletes an uploaded picture. Pictures from Google or Discord aren't ours, so they are left alone. */
export async function removeAvatar(url: string | null | undefined) {
    const name = url?.startsWith(AVATAR_PREFIX)
        ? url.slice(AVATAR_PREFIX.length)
        : "";
    if (NAME.test(name)) await unlink(path.join(DIR, name)).catch(() => {});
}

export async function readAvatar(name: string) {
    if (!NAME.test(name)) return null;
    const bytes = await readFile(path.join(DIR, name)).catch(() => null);
    return bytes
        ? { bytes, type: TYPES[name.split(".").pop() as keyof typeof TYPES] }
        : null;
}
