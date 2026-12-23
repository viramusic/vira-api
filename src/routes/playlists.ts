import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { prisma } from "../db/prisma.js";
import { badRequest, notFound } from "../http/errors.js";
import {
    optionalUser,
    requireUser,
    type AuthedRequest,
} from "../middleware/auth.js";
import {
    canEditPlaylist,
    findPlaylistBySource,
    getPlaylistRole,
    logPlaylistActivity,
    playlistCreateSchema,
    playlistTrackInputSchema,
    savePlaylistWithTracks,
    savePlaylistWithTracksBySource,
    tagDescription,
} from "../services/playlistService.js";
import { normalizeUsernameKey } from "../services/username.js";
import {
    optionalArtworkSchema,
} from "../services/validation.js";

export function registerPlaylistRoutes(
    app: FastifyInstance<any, any, any, any>,
) {
    // Playlists (auth required)
    app.get("/api/v1/me/playlists", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        // ?full=1 returns every playlist with its songs, which saves the app one request per playlist.
        const full = (req.query as any)?.full === "1";
        const itemsInclude = full
            ? { items: { orderBy: { position: "asc" as const } } }
            : {};
        const [owned, collab] = await Promise.all([
            prisma.playlist.findMany({
                where: { userId: r.user!.id },
                orderBy: { updatedAt: "desc" },
                include: {
                    _count: { select: { items: true } },
                    ...itemsInclude,
                    user: {
                        select: {
                            id: true,
                            username: true,
                            profileImage: true,
                        },
                    },
                },
            }),
            prisma.playlistCollaborator.findMany({
                where: { userId: r.user!.id },
                include: {
                    playlist: {
                        include: {
                            _count: { select: { items: true } },
                            ...itemsInclude,
                            user: {
                                select: {
                                    id: true,
                                    username: true,
                                    profileImage: true,
                                },
                            },
                        },
                    },
                },
                orderBy: { createdAt: "desc" },
            }),
        ]);
        const map = new Map<string, any>();
        for (const p of owned) map.set(p.id, { ...p, role: "owner" });
        for (const c of collab)
            if (c.playlist)
                map.set(c.playlist.id, { ...c.playlist, role: "editor" });
        const playlists = Array.from(map.values()).sort(
            (a, b) => +new Date(b.updatedAt) - +new Date(a.updatedAt),
        );
        return {
            items: playlists.map((p) => ({
                ...(full ? { items: p.items } : {}),
                id: p.id,
                name: p.name,
                description: p.description,
                // Do not auto-assign artwork from tracks; only explicit playlist artwork.
                artwork: p.artwork || null,
                isPublic: p.isPublic,
                trackCount: p._count.items,
                createdAt: p.createdAt,
                updatedAt: p.updatedAt,
                role: p.role,
                owner: p.user
                    ? {
                          id: p.user.id,
                          username: p.user.username,
                          profileImage: p.user.profileImage,
                      }
                    : null,
            })),
        };
    });

    app.get("/api/v1/me/playlists/:id", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const { id } = req.params as { id: string };
        const access = await getPlaylistRole(id, r.user!.id);
        if (
            !access.playlist ||
            (access.role !== "owner" && access.role !== "editor")
        )
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Playlist not found" },
            });
        const pl = await prisma.playlist.findUnique({
            where: { id },
            include: {
                items: { orderBy: { position: "asc" } },
                user: {
                    select: { id: true, username: true, profileImage: true },
                },
                collaborators: {
                    include: {
                        user: {
                            select: {
                                id: true,
                                username: true,
                                profileImage: true,
                            },
                        },
                    },
                },
            },
        });
        if (!pl)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Playlist not found" },
            });
        return { playlist: pl, role: access.role };
    });

    app.post("/api/v1/me/playlists", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const body = playlistCreateSchema.safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: body.error.message },
            });
        const data = body.data;
        const description = tagDescription(
            data.description,
            data.source,
            data.sourcePlaylistId,
        );
        if (data.source && data.sourcePlaylistId) {
            // Importing the same source playlist again updates it instead of duplicating.
            const { playlist, existing } = await savePlaylistWithTracksBySource({
                userId: r.user!.id,
                name: data.name,
                description,
                artwork: data.artwork ?? null,
                isPublic: data.isPublic,
                tracks: data.tracks,
                source: data.source,
                sourcePlaylistId: data.sourcePlaylistId,
            });
            return reply.code(existing ? 200 : 201).send({ playlist });
        }
        const playlist = await savePlaylistWithTracks({
            userId: r.user!.id,
            name: data.name,
            description,
            artwork: data.artwork ?? null,
            isPublic: data.isPublic,
            tracks: data.tracks,
        });
        return reply.code(201).send({ playlist });
    });

    app.delete("/api/v1/me/playlists/:id", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const { id } = req.params as { id: string };
        await prisma.playlist.deleteMany({
            where: { id, userId: r.user!.id },
        });
        return { ok: true };
    });

    // User search for invites (usernames only; emails are never searchable)
    app.get("/api/v1/users/search", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const q = String((req.query as any)?.q || "")
            .trim()
            .slice(0, 100);
        if (!q) return { items: [] };
        const users = await prisma.user.findMany({
            where: {
                usernameKey: { contains: normalizeUsernameKey(q) },
                NOT: { id: r.user!.id },
            },
            select: { id: true, username: true, profileImage: true },
            take: 10,
        });
        return { items: users };
    });

    // Update playlist (owner only)
    app.put("/api/v1/me/playlists/:id", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const { id } = req.params as { id: string };
        const pl = await prisma.playlist.findUnique({ where: { id } });
        if (!pl)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Playlist not found" },
            });
        if (pl.userId !== r.user!.id)
            return reply.code(403).send({
                error: {
                    code: "FORBIDDEN",
                    message: "Only the owner can edit this playlist",
                },
            });
        const body = z
            .object({
                name: z.string().min(1).max(120).optional(),
                description: z.string().max(1000).optional().nullable(),
                artwork: optionalArtworkSchema,
                isPublic: z.boolean().optional(),
            })
            .safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: body.error.message },
            });
        const data = body.data;
        // No automatic artwork assignment; only explicit user-provided artwork is stored.
        const updated = await prisma.playlist.update({
            where: { id },
            data: {
                name: data.name ?? pl.name,
                description:
                    data.description !== undefined
                        ? data.description
                        : pl.description,
                artwork:
                    data.artwork !== undefined
                        ? data.artwork || null
                        : pl.artwork,
                isPublic: data.isPublic ?? pl.isPublic,
            },
            include: {
                items: { orderBy: { position: "asc" } },
                collaborators: {
                    include: {
                        user: {
                            select: {
                                id: true,
                                username: true,
                                profileImage: true,
                            },
                        },
                    },
                },
            },
        });
        await logPlaylistActivity(id, r.user!.id, "playlist_updated", {
            name: updated.name,
            isPublic: updated.isPublic,
        });
        return { playlist: updated };
    });

    // Add track to playlist (owner or collaborator)
    app.post("/api/v1/me/playlists/:id/tracks", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const { id } = req.params as { id: string };
        const access = await canEditPlaylist(id, r.user!.id);
        if (!access.playlist)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Playlist not found" },
            });
        if (!access.canEdit)
            return reply.code(403).send({
                error: { code: "FORBIDDEN", message: "No permission" },
            });
        const body = playlistTrackInputSchema.safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: body.error.message },
            });
        const data = body.data;
        const metadata = {
            ...(data.metadata &&
            typeof data.metadata === "object" &&
            !Array.isArray(data.metadata)
                ? (data.metadata as Record<string, unknown>)
                : {}),
            addedBy: r.user!.id,
        };
        // Locking the playlist row serializes position assignment across requests and servers.
        const result = await prisma.$transaction(async (tx) => {
            const locked = await tx.$queryRaw<{ id: string }[]>`
                SELECT "id" FROM "Playlist" WHERE "id" = ${id} FOR UPDATE
            `;
            if (!locked.length) throw notFound("Playlist not found");
            const existing = await tx.playlistTrack.findFirst({
                where: {
                    playlistId: id,
                    OR: [
                        ...(data.provider && data.providerId
                            ? [
                                  {
                                      provider: data.provider,
                                      providerId: data.providerId,
                                  },
                              ]
                            : []),
                        { title: data.title, artistName: data.artistName },
                    ],
                },
            });
            if (existing)
                return { item: existing, duplicate: true as const };
            const last = await tx.playlistTrack.findFirst({
                where: { playlistId: id },
                orderBy: { position: "desc" },
                select: { position: true },
            });
            const item = await tx.playlistTrack.create({
                data: {
                    playlistId: id,
                    position: (last?.position ?? -1) + 1,
                    title: data.title,
                    artistName: data.artistName,
                    albumTitle: data.albumTitle ?? null,
                    artwork: data.artwork ?? null,
                    duration: data.duration ?? 0,
                    provider: data.provider ?? null,
                    providerId: data.providerId ?? null,
                    sourceUrl: data.sourceUrl ?? null,
                    metadata,
                },
            });
            await tx.playlist.update({
                where: { id },
                data: { updatedAt: new Date() },
            });
            return { item, duplicate: false as const };
        });
        if (result.duplicate)
            return { item: result.item, duplicate: true };
        await logPlaylistActivity(id, r.user!.id, "track_added", {
            title: data.title,
            artistName: data.artistName,
            trackId: result.item.id,
        });
        return reply.code(201).send(result);
    });

    // Remove track (owner or collaborator)
    app.delete(
        "/api/v1/me/playlists/:id/tracks/:trackId",
        async (req, reply) => {
            const r = req as AuthedRequest;
            await requireUser(r, reply);
            if (reply.sent) return;
            const { id, trackId } = req.params as {
                id: string;
                trackId: string;
            };
            const access = await canEditPlaylist(id, r.user!.id);
            if (!access.playlist)
                return reply.code(404).send({
                    error: {
                        code: "NOT_FOUND",
                        message: "Playlist not found",
                    },
                });
            if (!access.canEdit)
                return reply.code(403).send({
                    error: { code: "FORBIDDEN", message: "No permission" },
                });
            const track = await prisma.$transaction(async (tx) => {
                const locked = await tx.$queryRaw<{ id: string }[]>`
                    SELECT "id" FROM "Playlist" WHERE "id" = ${id} FOR UPDATE
                `;
                if (!locked.length) throw notFound("Playlist not found");
                const found = await tx.playlistTrack.findFirst({
                    where: { id: trackId, playlistId: id },
                });
                if (!found) return null;
                await tx.playlistTrack.delete({ where: { id: trackId } });
                // recompact positions
                const remaining = await tx.playlistTrack.findMany({
                    where: { playlistId: id },
                    orderBy: { position: "asc" },
                    select: { id: true },
                });
                for (let i = 0; i < remaining.length; i++) {
                    await tx.playlistTrack.update({
                        where: { id: remaining[i].id },
                        data: { position: i },
                    });
                }
                await tx.playlist.update({
                    where: { id },
                    data: { updatedAt: new Date() },
                });
                return found;
            });
            if (!track)
                return reply.code(404).send({
                    error: {
                        code: "NOT_FOUND",
                        message: "Track not found",
                    },
                });
            await logPlaylistActivity(id, r.user!.id, "track_removed", {
                title: track.title,
                artistName: track.artistName,
                trackId,
            });
            return { ok: true };
        },
    );

    // Reorder tracks (owner or collaborator)
    app.put("/api/v1/me/playlists/:id/reorder", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const { id } = req.params as { id: string };
        const access = await canEditPlaylist(id, r.user!.id);
        if (!access.playlist)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Playlist not found" },
            });
        if (!access.canEdit)
            return reply.code(403).send({
                error: { code: "FORBIDDEN", message: "No permission" },
            });
        const body = z
            .object({
                trackIds: z
                    .array(z.string().min(1).max(100))
                    .min(1)
                    .max(5000),
            })
            .safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: body.error.message },
            });
        // Locking the playlist row serializes reorders with track adds/removes.
        await prisma.$transaction(async (tx) => {
            const locked = await tx.$queryRaw<{ id: string }[]>`
                SELECT "id" FROM "Playlist" WHERE "id" = ${id} FOR UPDATE
            `;
            if (!locked.length) throw notFound("Playlist not found");
            const tracks = await tx.playlistTrack.findMany({
                where: { playlistId: id },
                select: { id: true },
            });
            const ids = new Set(tracks.map((t: { id: string }) => t.id));
            if (
                body.data.trackIds.length !== tracks.length ||
                body.data.trackIds.some((tid: string) => !ids.has(tid))
            ) {
                throw badRequest(
                    "trackIds must include every playlist track exactly once",
                );
            }
            // two-phase to avoid unique(position) conflicts
            for (let i = 0; i < body.data.trackIds.length; i++) {
                await tx.playlistTrack.update({
                    where: { id: body.data.trackIds[i] },
                    data: { position: -(i + 1) },
                });
            }
            for (let i = 0; i < body.data.trackIds.length; i++) {
                await tx.playlistTrack.update({
                    where: { id: body.data.trackIds[i] },
                    data: { position: i },
                });
            }
            await tx.playlist.update({
                where: { id },
                data: { updatedAt: new Date() },
            });
        });
        await logPlaylistActivity(id, r.user!.id, "tracks_reordered", {
            count: body.data.trackIds.length,
        });
        return { ok: true };
    });

    // Playlist details (owner/collaborator/public viewer)
    app.get("/api/v1/playlists/:id", async (req, reply) => {
        const r = req as AuthedRequest;
        await optionalUser(r);
        const { id } = req.params as { id: string };
        const pl = await prisma.playlist.findUnique({
            where: { id },
            include: {
                user: {
                    select: { id: true, username: true, profileImage: true },
                },
                items: { orderBy: { position: "asc" } },
                collaborators: {
                    include: {
                        user: {
                            select: {
                                id: true,
                                username: true,
                                profileImage: true,
                            },
                        },
                    },
                },
            },
        });
        if (!pl)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Playlist not found" },
            });
        const uid = r.user?.id;
        const isOwner = !!uid && uid === pl.userId;
        const isCollab =
            !!uid &&
            pl.collaborators.some(
                (c: { userId: string }) => c.userId === uid,
            );
        if (!pl.isPublic && !isOwner && !isCollab)
            return reply.code(403).send({
                error: {
                    code: "FORBIDDEN",
                    message: "This playlist is private",
                },
            });
        return {
            playlist: pl,
            role: isOwner ? "owner" : isCollab ? "editor" : "viewer",
        };
    });

    // Collaborators / invites
    app.get("/api/v1/me/playlists/:id/collaborators", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const { id } = req.params as { id: string };
        const access = await getPlaylistRole(id, r.user!.id);
        if (!access.playlist)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Playlist not found" },
            });
        if (!access.role)
            return reply.code(403).send({
                error: { code: "FORBIDDEN", message: "No access" },
            });
        const [collaborators, invites] = await Promise.all([
            prisma.playlistCollaborator.findMany({
                where: { playlistId: id },
                include: {
                    user: {
                        select: {
                            id: true,
                            username: true,
                            profileImage: true,
                        },
                    },
                },
                orderBy: { createdAt: "asc" },
            }),
            // Pending invites are the owner's business; viewers and editors only see actual collaborators.
            access.role === "owner"
                ? prisma.playlistInvite.findMany({
                      where: { playlistId: id, status: "pending" },
                      include: {
                          invitedUser: {
                              select: {
                                  id: true,
                                  username: true,
                                  profileImage: true,
                              },
                          },
                      },
                      orderBy: { createdAt: "desc" },
                  })
                : Promise.resolve([]),
        ]);
        return { collaborators, invites };
    });

    app.post("/api/v1/me/playlists/:id/invites", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const { id } = req.params as { id: string };
        const pl = await prisma.playlist.findUnique({ where: { id } });
        if (!pl)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Playlist not found" },
            });
        if (pl.userId !== r.user!.id)
            return reply.code(403).send({
                error: {
                    code: "FORBIDDEN",
                    message: "Only the owner can invite collaborators",
                },
            });
        const body = z
            .object({ username: z.string().trim().min(1).max(40) })
            .safeParse(req.body);
        if (!body.success)
            return reply.code(400).send({
                error: { code: "BAD_REQUEST", message: body.error.message },
            });
        const target = await prisma.user.findUnique({
            where: { usernameKey: normalizeUsernameKey(body.data.username) },
            select: { id: true, username: true, profileImage: true },
        });
        if (!target)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "User not found" },
            });
        if (target.id === r.user!.id)
            return reply.code(400).send({
                error: {
                    code: "BAD_REQUEST",
                    message: "You already own this playlist",
                },
            });
        const existingCollab = await prisma.playlistCollaborator.findUnique({
            where: { playlistId_userId: { playlistId: id, userId: target.id } },
        });
        if (existingCollab)
            return reply.code(409).send({
                error: {
                    code: "ALREADY_COLLABORATOR",
                    message: "User is already a collaborator",
                },
            });
        const inviteWhere = {
            playlistId_invitedUserId: {
                playlistId: id,
                invitedUserId: target.id,
            },
        };
        const inviteData = {
            status: "pending",
            invitedById: r.user!.id,
            respondedAt: null,
            createdAt: new Date(),
        };
        const inviteInclude = {
            invitedUser: {
                select: { id: true, username: true, profileImage: true },
            },
        };
        let invite;
        try {
            invite = await prisma.playlistInvite.upsert({
                where: inviteWhere,
                update: inviteData,
                create: {
                    playlistId: id,
                    invitedUserId: target.id,
                    invitedById: r.user!.id,
                    status: "pending",
                },
                include: inviteInclude,
            });
        } catch (err) {
            // Two concurrent invites can both miss the row and race to create it.
            if ((err as { code?: string })?.code !== "P2002") throw err;
            invite = await prisma.playlistInvite.update({
                where: inviteWhere,
                data: inviteData,
                include: inviteInclude,
            });
        }
        await logPlaylistActivity(id, r.user!.id, "invite_sent", {
            invitedUserId: target.id,
            username: target.username,
        });
        return reply.code(201).send({ invite });
    });

    app.get("/api/v1/me/playlist-invites", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const items = await prisma.playlistInvite.findMany({
            where: { invitedUserId: r.user!.id, status: "pending" },
            include: {
                playlist: {
                    select: {
                        id: true,
                        name: true,
                        artwork: true,
                        userId: true,
                        user: {
                            select: { username: true, profileImage: true },
                        },
                    },
                },
                invitedBy: {
                    select: { id: true, username: true, profileImage: true },
                },
            },
            orderBy: { createdAt: "desc" },
        });
        return { items };
    });

    app.post("/api/v1/me/playlist-invites/:id/accept", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const { id } = req.params as { id: string };
        const invite = await prisma.playlistInvite.findUnique({
            where: { id },
        });
        if (!invite || invite.invitedUserId !== r.user!.id)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Invite not found" },
            });
        // Conditional transition: concurrent accept/decline can only win once.
        const accepted = await prisma.$transaction(async (tx) => {
            const updated = await tx.playlistInvite.updateMany({
                where: {
                    id,
                    invitedUserId: r.user!.id,
                    status: "pending",
                },
                data: { status: "accepted", respondedAt: new Date() },
            });
            if (updated.count === 0) return false;
            await tx.playlistCollaborator.upsert({
                where: {
                    playlistId_userId: {
                        playlistId: invite.playlistId,
                        userId: r.user!.id,
                    },
                },
                update: {},
                create: {
                    playlistId: invite.playlistId,
                    userId: r.user!.id,
                    role: "editor",
                },
            });
            return true;
        });
        if (!accepted)
            return reply.code(400).send({
                error: {
                    code: "INVALID_STATE",
                    message: "Invite already handled",
                },
            });
        await logPlaylistActivity(
            invite.playlistId,
            r.user!.id,
            "collaborator_joined",
            { userId: r.user!.id },
        );
        return { ok: true };
    });

    app.post("/api/v1/me/playlist-invites/:id/decline", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const { id } = req.params as { id: string };
        const invite = await prisma.playlistInvite.findUnique({
            where: { id },
        });
        if (!invite || invite.invitedUserId !== r.user!.id)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Invite not found" },
            });
        const declined = await prisma.playlistInvite.updateMany({
            where: {
                id,
                invitedUserId: r.user!.id,
                status: "pending",
            },
            data: { status: "declined", respondedAt: new Date() },
        });
        if (declined.count === 0)
            return reply.code(400).send({
                error: {
                    code: "INVALID_STATE",
                    message: "Invite already handled",
                },
            });
        return { ok: true };
    });

    app.delete(
        "/api/v1/me/playlists/:id/collaborators/:userId",
        async (req, reply) => {
            const r = req as AuthedRequest;
            await requireUser(r, reply);
            if (reply.sent) return;
            const { id, userId } = req.params as { id: string; userId: string };
            const pl = await prisma.playlist.findUnique({ where: { id } });
            if (!pl)
                return reply.code(404).send({
                    error: {
                        code: "NOT_FOUND",
                        message: "Playlist not found",
                    },
                });
            if (pl.userId !== r.user!.id)
                return reply.code(403).send({
                    error: {
                        code: "FORBIDDEN",
                        message: "Only the owner can remove collaborators",
                    },
                });
            await prisma.playlistCollaborator.deleteMany({
                where: { playlistId: id, userId },
            });
            await prisma.playlistInvite.updateMany({
                where: {
                    playlistId: id,
                    invitedUserId: userId,
                    status: "pending",
                },
                data: { status: "declined", respondedAt: new Date() },
            });
            await logPlaylistActivity(id, r.user!.id, "collaborator_removed", {
                userId,
            });
            return { ok: true };
        },
    );

    app.post("/api/v1/me/playlists/:id/leave", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const { id } = req.params as { id: string };
        const pl = await prisma.playlist.findUnique({
            where: { id },
            select: { id: true, userId: true },
        });
        if (!pl)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Playlist not found" },
            });
        if (pl.userId === r.user!.id)
            return reply.code(400).send({
                error: {
                    code: "BAD_REQUEST",
                    message: "You own this playlist; delete it instead.",
                },
            });
        const deleted = await prisma.playlistCollaborator.deleteMany({
            where: { playlistId: id, userId: r.user!.id },
        });
        // Only a real collaborator leaving is worth recording.
        if (deleted.count > 0)
            await logPlaylistActivity(id, r.user!.id, "collaborator_left", {
                userId: r.user!.id,
            });
        return { ok: true };
    });

    app.get("/api/v1/me/playlists/:id/activity", async (req, reply) => {
        const r = req as AuthedRequest;
        await requireUser(r, reply);
        if (reply.sent) return;
        const { id } = req.params as { id: string };
        const access = await getPlaylistRole(id, r.user!.id);
        if (!access.playlist)
            return reply.code(404).send({
                error: { code: "NOT_FOUND", message: "Playlist not found" },
            });
        if (!access.role)
            return reply.code(403).send({
                error: { code: "FORBIDDEN", message: "No access" },
            });
        const items = await prisma.playlistActivity.findMany({
            where: { playlistId: id },
            include: {
                actor: {
                    select: { id: true, username: true, profileImage: true },
                },
            },
            orderBy: { createdAt: "desc" },
            take: 50,
        });
        return { items };
    });

    app.get("/api/v1/share/playlists/:id", async (req, reply) => {
        const { id } = req.params as { id: string };
        const pl = await prisma.playlist.findUnique({
            where: { id },
            select: {
                id: true,
                name: true,
                description: true,
                artwork: true,
                isPublic: true,
                user: { select: { username: true } },
                items: {
                    orderBy: { position: "asc" },
                    select: {
                        id: true,
                        title: true,
                        artistName: true,
                        albumTitle: true,
                        artwork: true,
                        duration: true,
                        provider: true,
                        providerId: true,
                        sourceUrl: true,
                    },
                },
            },
        });
        // The same answer for private and missing, so ids can't be probed.
        if (!pl?.isPublic)
            return reply.code(404).send({
                error: {
                    code: "NOT_FOUND",
                    message: "This playlist isn't shared",
                },
            });
        const { user, isPublic: _isPublic, ...rest } = pl;
        // Files on the owner's PC can't be played by anyone else.
        const items = pl.items.filter(
            (t: { providerId: string | null }) =>
                !t.providerId?.startsWith("local"),
        );
        return { playlist: { ...rest, items }, owner: user.username };
    });
}
