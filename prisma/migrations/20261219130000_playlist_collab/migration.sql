-- Playlist collaboration, invites, activity
CREATE TABLE "PlaylistCollaborator" (
  "id" TEXT NOT NULL,
  "playlistId" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "role" TEXT NOT NULL DEFAULT 'editor',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlaylistCollaborator_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PlaylistCollaborator_playlistId_userId_key" ON "PlaylistCollaborator"("playlistId", "userId");
CREATE INDEX "PlaylistCollaborator_userId_idx" ON "PlaylistCollaborator"("userId");

CREATE TABLE "PlaylistInvite" (
  "id" TEXT NOT NULL,
  "playlistId" TEXT NOT NULL,
  "invitedUserId" TEXT NOT NULL,
  "invitedById" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "respondedAt" TIMESTAMP(3),
  CONSTRAINT "PlaylistInvite_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PlaylistInvite_playlistId_invitedUserId_key" ON "PlaylistInvite"("playlistId", "invitedUserId");
CREATE INDEX "PlaylistInvite_invitedUserId_status_idx" ON "PlaylistInvite"("invitedUserId", "status");
CREATE INDEX "PlaylistInvite_playlistId_status_idx" ON "PlaylistInvite"("playlistId", "status");

CREATE TABLE "PlaylistActivity" (
  "id" TEXT NOT NULL,
  "playlistId" TEXT NOT NULL,
  "actorId" TEXT,
  "action" TEXT NOT NULL,
  "details" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PlaylistActivity_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PlaylistActivity_playlistId_createdAt_idx" ON "PlaylistActivity"("playlistId", "createdAt");

ALTER TABLE "PlaylistCollaborator" ADD CONSTRAINT "PlaylistCollaborator_playlistId_fkey" FOREIGN KEY ("playlistId") REFERENCES "Playlist"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlaylistCollaborator" ADD CONSTRAINT "PlaylistCollaborator_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PlaylistInvite" ADD CONSTRAINT "PlaylistInvite_playlistId_fkey" FOREIGN KEY ("playlistId") REFERENCES "Playlist"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlaylistInvite" ADD CONSTRAINT "PlaylistInvite_invitedUserId_fkey" FOREIGN KEY ("invitedUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlaylistInvite" ADD CONSTRAINT "PlaylistInvite_invitedById_fkey" FOREIGN KEY ("invitedById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PlaylistActivity" ADD CONSTRAINT "PlaylistActivity_playlistId_fkey" FOREIGN KEY ("playlistId") REFERENCES "Playlist"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlaylistActivity" ADD CONSTRAINT "PlaylistActivity_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
