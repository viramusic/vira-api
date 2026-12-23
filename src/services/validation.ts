import { Prisma } from "@prisma/client";
import { z } from "zod";

/** Maximum size of a data URL/artwork string accepted in JSON bodies (kept below Fastify's 1 MiB body limit). */
export const MAX_ARTWORK_CHARS = 700_000;

export const optionalArtworkSchema = z
    .string()
    .max(MAX_ARTWORK_CHARS)
    .nullable()
    .optional();

/** Accepts any JSON value, but caps its serialized size so arbitrary blobs can't be stored. */
export function jsonValueSchema(maxChars: number) {
    return z.unknown().refine(
        (value) => {
            if (value === undefined) return true;
            try {
                return JSON.stringify(value).length <= maxChars;
            } catch {
                return false;
            }
        },
        { message: `JSON value must be at most ${maxChars} characters` },
    );
}

export const metadataSchema = jsonValueSchema(8_000).optional();
export const preferencesSchema = jsonValueSchema(16_000).optional();

/** Converts a validated JSON value into something Prisma accepts for a nullable Json column. */
export function jsonInput(
    value: unknown,
): Prisma.InputJsonValue | typeof Prisma.DbNull | undefined {
    if (value === undefined) return undefined;
    if (value === null) return Prisma.DbNull;
    return value as Prisma.InputJsonValue;
}
