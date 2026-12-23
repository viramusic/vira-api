import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../db/prisma.js";
import { notFound } from "../http/errors.js";
import {
    jsonInput,
    metadataSchema,
    optionalArtworkSchema,
} from "./validation.js";

export const MAX_PLAYLIST_TRACKS = 2000;

const shortText = z.string().min(1).max(300);
const optionalShortText = z.string().max(300).optional().nullable();
const optionalUrl = z.string().max(2000).optional().nullable();

export const playlistTrackInputSchema = z.object({
    title: shortText,
    artistName: z.string().min(1).max(300).default("Unknown Artist"),
    albumTitle: optionalShortText,
    artwork: optionalArtworkSchema,
    duration: z.number().int().min(0).max(86_400).optional().default(0),
    provider: z.string().max(40).optional().nullable(),
    providerId: z.string().max(200).optional().nullable(),
    sourceUrl: optionalUrl,
    metadata: metadataSchema,
});

export type PlaylistTrackInput = z.infer<typeof playlistTrackInputSchema>;

export const playlistCreateSchema = z.object({
    name: z.string().min(1).max(120),
    description: z.string().max(500).optional().nullable(),
    artwork: optionalArtworkSchema,
    isPublic: z.boolean().optional().default(false),
    source: z.string().max(40).optional().nullable(),
    sourcePlaylistId: z.string().max(300).optional().nullable(),
    tracks: z
        .array(playlistTrackInputSchema)
        .max(MAX_PLAYLIST_TRACKS)
        .optional()
        .default([]),
});

export type PlaylistTrackRow = {
    trackId?: string | null;
    title: string;
    artistName: string;
    albumTitle?: string | null;
    artwork?: string | null;
    duration?: number;
    provider?: string | null;
    providerId?: string | null;
    sourceUrl?: string | null;
    metadata?: unknown;
};

/** Maps tracks to rows for Prisma's nested `items.create`, keeping source order. */
export function playlistItemCreates(tracks: PlaylistTrackRow[]) {
    return tracks.map((t, position) => ({
        position,
        ...(t.trackId ? { trackId: t.trackId } : {}),
        title: t.title,
        artistName: t.artistName,
        albumTitle: t.albumTitle ?? null,
        artwork: t.artwork ?? null,
        duration: t.duration ?? 0,
        provider: t.provider ?? null,
        providerId: t.providerId ?? null,
        sourceUrl: t.sourceUrl ?? null,
        metadata: jsonInput(t.metadata),
    }));
}

export function sourceTag(source: string, sourcePlaylistId: string) {
    return `[source:${source}:${sourcePlaylistId}]`;
}

export function tagDescription(
    description: string | null | undefined,
    source?: string | null,
    sourcePlaylistId?: string | null,
) {
    const desc = description ?? null;
    if (!source || !sourcePlaylistId) return desc;
    return [desc, sourceTag(source, sourcePlaylistId)].filter(Boolean).join(" ");
}

export function findPlaylistBySource(
    userId: string,
    source?: string | null,
    sourcePlaylistId?: string | null,
) {
    if (!source || !sourcePlaylistId) return Promise.resolve(null);
    return prisma.playlist.findFirst({
        where: {
            userId,
            description: { contains: sourceTag(source, sourcePlaylistId) },
        },
        select: { id: true },
    });
}

export type SavePlaylistInput = {
    userId: string;
    existingId?: string | null;
    name: string;
    description: string | null;
    artwork: string | null;
    isPublic?: boolean;
    tracks: PlaylistTrackRow[];
};

async function writePlaylistWithTracks(
    tx: Prisma.TransactionClient,
    input: SavePlaylistInput,
) {
    const items = playlistItemCreates(input.tracks);
    const include = {
        items: { orderBy: { position: "asc" as const } },
        _count: { select: { items: true } },
    };
    if (input.existingId) {
        // The row lock serializes concurrent replacements with add/remove/reorder writes.
        const locked = await tx.$queryRaw<{ id: string }[]>`
            SELECT "id" FROM "Playlist" WHERE "id" = ${input.existingId} FOR UPDATE
        `;
        if (!locked.length) throw notFound("Playlist not found");
        return tx.playlist.update({
            where: { id: input.existingId },
            data: {
                name: input.name,
                description: input.description,
                artwork: input.artwork,
                ...(input.isPublic !== undefined
                    ? { isPublic: input.isPublic }
                    : {}),
                items: { deleteMany: {}, create: items },
            },
            include,
        });
    }
    return tx.playlist.create({
        data: {
            userId: input.userId,
            name: input.name,
            description: input.description,
            artwork: input.artwork,
            isPublic: input.isPublic ?? false,
            items: { create: items },
        },
        include,
    });
}

/** Creates a playlist or replaces an existing one's songs, in one transaction. */
export async function savePlaylistWithTracks(input: SavePlaylistInput) {
    return prisma.$transaction((tx) => writePlaylistWithTracks(tx, input), {
        timeout: 30_000,
    });
}

/**
 * Saves an imported playlist, serializing lookups per user so two concurrent
 * imports of the same source can't create duplicates.
 */
export async function savePlaylistWithTracksBySource(
    input: SavePlaylistInput & {
        source: string;
        sourcePlaylistId: string;
    },
) {
    return prisma.$transaction(
        async (tx) => {
            await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${input.userId} FOR UPDATE`;
            const existing = await tx.playlist.findFirst({
                where: {
                    userId: input.userId,
                    description: {
                        contains: sourceTag(input.source, input.sourcePlaylistId),
                    },
                },
                select: { id: true },
            });
            const playlist = await writePlaylistWithTracks(tx, {
                ...input,
                existingId: existing?.id,
            });
            return { playlist, existing: Boolean(existing) };
        },
        { timeout: 30_000 },
    );
}

export async function getPlaylistRole(playlistId: string, userId: string) {
    const pl = await prisma.playlist.findUnique({
        where: { id: playlistId },
        select: { id: true, userId: true, isPublic: true },
    });
    if (!pl)
        return {
            playlist: null,
            role: null as null | "owner" | "editor" | "viewer",
        };
    if (pl.userId === userId) return { playlist: pl, role: "owner" as const };
    const collab = await prisma.playlistCollaborator.findUnique({
        where: { playlistId_userId: { playlistId, userId } },
        select: { id: true },
    });
    if (collab) return { playlist: pl, role: "editor" as const };
    if (pl.isPublic) return { playlist: pl, role: "viewer" as const };
    return {
        playlist: pl,
        role: null as null | "owner" | "editor" | "viewer",
    };
}

export async function canEditPlaylist(playlistId: string, userId: string) {
    const r = await getPlaylistRole(playlistId, userId);
    return { ...r, canEdit: r.role === "owner" || r.role === "editor" };
}

export async function logPlaylistActivity(
    playlistId: string,
    actorId: string | null,
    action: string,
    details?: any,
) {
    await prisma.playlistActivity
        .create({
            data: {
                playlistId,
                actorId,
                action,
                details: jsonInput(details),
            },
        })
        .catch(() => {});
}
