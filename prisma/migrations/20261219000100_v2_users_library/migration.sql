-- Vira v2: users, sessions, library, playlists, history, recommendations
CREATE TABLE "User" (
  "id" TEXT NOT NULL,
  "email" TEXT NOT NULL,
  "username" TEXT NOT NULL,
  "passwordHash" TEXT,
  "profileImage" TEXT,
  "provider" TEXT NOT NULL DEFAULT 'email',
  "providerId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "lastLoginAt" TIMESTAMP(3),
  CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "User_email_key" ON "User"("email");
CREATE INDEX "User_provider_providerId_idx" ON "User"("provider","providerId");

CREATE TABLE "Account" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "providerAccountId" TEXT NOT NULL,
  "accessToken" TEXT,
  "refreshToken" TEXT,
  "expiresAt" TIMESTAMP(3),
  "scope" TEXT,
  "tokenType" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Account_provider_providerAccountId_key" ON "Account"("provider","providerAccountId");
CREATE INDEX "Account_userId_idx" ON "Account"("userId");

CREATE TABLE "Session" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "userAgent" TEXT,
  "ipHash" TEXT,
  CONSTRAINT "Session_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "Session_tokenHash_key" ON "Session"("tokenHash");
CREATE INDEX "Session_userId_idx" ON "Session"("userId");
CREATE INDEX "Session_expiresAt_idx" ON "Session"("expiresAt");

CREATE TABLE "UserSettings" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "theme" TEXT NOT NULL DEFAULT 'system',
  "accent" TEXT NOT NULL DEFAULT 'white',
  "volume" DOUBLE PRECISION NOT NULL DEFAULT 0.8,
  "explicitFilter" BOOLEAN NOT NULL DEFAULT false,
  "autoplay" BOOLEAN NOT NULL DEFAULT true,
  "crossfadeSeconds" INTEGER NOT NULL DEFAULT 0,
  "preferredQuality" TEXT NOT NULL DEFAULT 'auto',
  "notificationsEnabled" BOOLEAN NOT NULL DEFAULT true,
  "preferences" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "UserSettings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "UserSettings_userId_key" ON "UserSettings"("userId");

CREATE TABLE "Playlist" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT,
  "artwork" TEXT,
  "isPublic" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Playlist_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Playlist_userId_idx" ON "Playlist"("userId");
CREATE INDEX "Playlist_updatedAt_idx" ON "Playlist"("updatedAt");

CREATE TABLE "PlaylistTrack" (
  "id" TEXT NOT NULL,
  "playlistId" TEXT NOT NULL,
  "trackId" TEXT,
  "position" INTEGER NOT NULL,
  "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "title" TEXT NOT NULL,
  "artistName" TEXT NOT NULL,
  "albumTitle" TEXT,
  "artwork" TEXT,
  "duration" INTEGER NOT NULL DEFAULT 0,
  "provider" TEXT,
  "providerId" TEXT,
  "sourceUrl" TEXT,
  "metadata" JSONB,
  CONSTRAINT "PlaylistTrack_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PlaylistTrack_playlistId_position_key" ON "PlaylistTrack"("playlistId","position");
CREATE INDEX "PlaylistTrack_playlistId_position_idx" ON "PlaylistTrack"("playlistId","position");
CREATE INDEX "PlaylistTrack_trackId_idx" ON "PlaylistTrack"("trackId");

CREATE TABLE "UserFavorite" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "trackId" TEXT,
  "provider" TEXT,
  "providerId" TEXT,
  "title" TEXT NOT NULL,
  "artistName" TEXT,
  "albumTitle" TEXT,
  "artwork" TEXT,
  "sourceUrl" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "UserFavorite_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "UserFavorite_userId_type_provider_providerId_key" ON "UserFavorite"("userId","type","provider","providerId");
CREATE INDEX "UserFavorite_userId_type_createdAt_idx" ON "UserFavorite"("userId","type","createdAt");

CREATE TABLE "FollowedArtist" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "artistId" TEXT,
  "provider" TEXT,
  "providerId" TEXT,
  "name" TEXT NOT NULL,
  "artwork" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FollowedArtist_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "FollowedArtist_userId_provider_providerId_key" ON "FollowedArtist"("userId","provider","providerId");
CREATE INDEX "FollowedArtist_userId_createdAt_idx" ON "FollowedArtist"("userId","createdAt");

CREATE TABLE "ListeningHistory" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "trackId" TEXT,
  "provider" TEXT,
  "providerId" TEXT,
  "title" TEXT NOT NULL,
  "artistName" TEXT NOT NULL,
  "albumTitle" TEXT,
  "artwork" TEXT,
  "duration" INTEGER NOT NULL DEFAULT 0,
  "playedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "completionPercent" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "playDurationSeconds" INTEGER NOT NULL DEFAULT 0,
  "skipped" BOOLEAN NOT NULL DEFAULT false,
  "metadata" JSONB,
  CONSTRAINT "ListeningHistory_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "ListeningHistory_userId_playedAt_idx" ON "ListeningHistory"("userId","playedAt");
CREATE INDEX "ListeningHistory_userId_artistName_idx" ON "ListeningHistory"("userId","artistName");
CREATE INDEX "ListeningHistory_userId_provider_providerId_idx" ON "ListeningHistory"("userId","provider","providerId");

CREATE TABLE "UserListeningStats" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "period" TEXT NOT NULL,
  "periodKey" TEXT NOT NULL,
  "playCount" INTEGER NOT NULL DEFAULT 0,
  "totalSeconds" INTEGER NOT NULL DEFAULT 0,
  "topArtist" TEXT,
  "topTrackTitle" TEXT,
  "metadata" JSONB,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "UserListeningStats_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "UserListeningStats_userId_period_periodKey_key" ON "UserListeningStats"("userId","period","periodKey");
CREATE INDEX "UserListeningStats_userId_period_idx" ON "UserListeningStats"("userId","period");

CREATE TABLE "DailyMix" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "slot" INTEGER NOT NULL,
  "title" TEXT NOT NULL,
  "subtitle" TEXT,
  "artwork" TEXT,
  "seedType" TEXT NOT NULL,
  "seedValue" TEXT,
  "generatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "validForDate" TEXT NOT NULL,
  "metadata" JSONB,
  CONSTRAINT "DailyMix_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DailyMix_userId_validForDate_slot_key" ON "DailyMix"("userId","validForDate","slot");
CREATE INDEX "DailyMix_userId_validForDate_idx" ON "DailyMix"("userId","validForDate");

CREATE TABLE "DailyMixTrack" (
  "id" TEXT NOT NULL,
  "mixId" TEXT NOT NULL,
  "trackId" TEXT,
  "position" INTEGER NOT NULL,
  "title" TEXT NOT NULL,
  "artistName" TEXT NOT NULL,
  "albumTitle" TEXT,
  "artwork" TEXT,
  "duration" INTEGER NOT NULL DEFAULT 0,
  "provider" TEXT,
  "providerId" TEXT,
  "sourceUrl" TEXT,
  "reason" TEXT,
  "metadata" JSONB,
  CONSTRAINT "DailyMixTrack_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DailyMixTrack_mixId_position_key" ON "DailyMixTrack"("mixId","position");
CREATE INDEX "DailyMixTrack_mixId_position_idx" ON "DailyMixTrack"("mixId","position");

ALTER TABLE "Account" ADD CONSTRAINT "Account_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Session" ADD CONSTRAINT "Session_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UserSettings" ADD CONSTRAINT "UserSettings_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Playlist" ADD CONSTRAINT "Playlist_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlaylistTrack" ADD CONSTRAINT "PlaylistTrack_playlistId_fkey" FOREIGN KEY ("playlistId") REFERENCES "Playlist"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "PlaylistTrack" ADD CONSTRAINT "PlaylistTrack_trackId_fkey" FOREIGN KEY ("trackId") REFERENCES "Track"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "UserFavorite" ADD CONSTRAINT "UserFavorite_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "UserFavorite" ADD CONSTRAINT "UserFavorite_trackId_fkey" FOREIGN KEY ("trackId") REFERENCES "Track"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "FollowedArtist" ADD CONSTRAINT "FollowedArtist_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "FollowedArtist" ADD CONSTRAINT "FollowedArtist_artistId_fkey" FOREIGN KEY ("artistId") REFERENCES "Artist"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "ListeningHistory" ADD CONSTRAINT "ListeningHistory_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ListeningHistory" ADD CONSTRAINT "ListeningHistory_trackId_fkey" FOREIGN KEY ("trackId") REFERENCES "Track"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "UserListeningStats" ADD CONSTRAINT "UserListeningStats_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DailyMix" ADD CONSTRAINT "DailyMix_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DailyMixTrack" ADD CONSTRAINT "DailyMixTrack_mixId_fkey" FOREIGN KEY ("mixId") REFERENCES "DailyMix"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "DailyMixTrack" ADD CONSTRAINT "DailyMixTrack_trackId_fkey" FOREIGN KEY ("trackId") REFERENCES "Track"("id") ON DELETE SET NULL ON UPDATE CASCADE;
