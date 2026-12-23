# Vira Music API

Backend for the Vira music app: search, playback resolution, accounts, playlists, listening rooms and playlist imports.

## Stack

- Node.js 20+, TypeScript, Fastify 5
- PostgreSQL through Prisma
- Redis or Upstash REST (optional; falls back to an in-memory cache)
- Lavalink v4, optionally preceded by NodeLink
- yt-dlp worker for YouTube lookups
- Music sources: Jamendo, Monochrome, Lavalink/YouTube, SoundCloud and Apple Music (via URL import), plus Audius as a search fallback
- Metadata and artwork: MusicBrainz and Cover Art Archive

## Setup

1. Install dependencies (pnpm is the package manager for this repo):
   ```bash
   pnpm install
   ```
2. Copy `.env.example` to `.env` and fill in the real values. Required:
   - `DATABASE_URL`
   - `JAMENDO_CLIENT_ID`
   - `LAVALINK_PASSWORD`
   Optional integrations (OAuth, Spotify import, Monochrome, Redis, Resend email, GitHub webhook) are enabled when their variables are set.
3. Generate the Prisma client and apply migrations:
   ```bash
   pnpm prisma:generate
   pnpm prisma:migrate
   ```
4. Start developing:
   ```bash
   pnpm dev
   ```
   Or build and run the compiled server:
   ```bash
   pnpm build
   pnpm start
   ```

## Scripts

| Command | What it does |
| --- | --- |
| `pnpm dev` | Watch mode with `tsx` |
| `pnpm build` | Type-check and emit `dist/` |
| `pnpm start` | Run `dist/index.js` |
| `pnpm typecheck` | Type-check without emitting |
| `pnpm test` | Run the Vitest suite |
| `pnpm prisma:generate` | Generate the Prisma client |
| `pnpm prisma:migrate` | Apply migrations in production |
| `pnpm prisma:migrate:dev` | Create/apply development migrations |
| `pnpm prisma:studio` | Open Prisma Studio |

Tests seed dummy `DATABASE_URL`, `JAMENDO_CLIENT_ID` and `LAVALINK_PASSWORD` values, so they run without a `.env` file or live services.

## Main API areas

- Health and configuration: `GET /api/v1/health`, `GET /api/v1/providers/status`
- Search and catalog: `/api/v1/search*`, `/api/v1/tracks*`, `/api/v1/artists*`, `/api/v1/albums*`
- Playback: `/api/v1/resolve/:query`, `/api/v1/tracks/:id/playback`, `/api/v1/video*`, `/api/v1/audio/:videoId`
- Lyrics: `/api/v1/lyrics` (lrc.red, LRCLIB search, lyrics.ovh fallback)
- Accounts: `/api/v1/auth/*` (email/password and Google/Discord OAuth), `/api/v1/me/*`
- Playlists and collaboration: `/api/v1/me/playlists*`, `/api/v1/playlists/:id`, `/api/v1/me/playlist-invites*`
- Listening rooms: `/api/v1/listen*` and the playback WebSocket at `/api/v1/me/playback`
- Imports: `/api/v1/import/playlist-url`, `/api/v1/import/spotify/playlist`, `/api/import/apple-music*`
- Admin API keys: `/api/v1/admin/api-keys*` (requires `API_SECRET` and the `x-admin-secret` header)
- Interactive docs: `/docs`

All error responses use `{ "error": { "code": "...", "message": "..." } }`.

## Deployment (PM2)

```bash
pnpm install --frozen-lockfile
pnpm prisma:generate
pnpm prisma:migrate
pnpm build
pm2 start ecosystem.config.cjs
pm2 save
```

The server handles `SIGINT` and `SIGTERM` gracefully, closing HTTP connections, Redis, Prisma, Lavalink and the yt-dlp worker.

## Configuration notes

- `API_SECRET` is required to use the admin API-key endpoints; without it they fail closed.
- `API_KEY_REQUIRED=true` enables the global API-key hook, which also accepts a valid `Authorization: Bearer <session token>` for signed-in users.
- `API_SECRET` and `LAVALINK_PASSWORD` are read from the environment only. Never commit `.env`.
- Lavalink must expose the v4 REST/WebSocket API. `NODELINK_URL` is optional and is tried before Lavalink.
- Spotify playlist import works through Lavalink when available, then public Spotify embeds/Web API; `SPOTIFY_CLIENT_ID`/`SPOTIFY_CLIENT_SECRET` enable the Web API path.
- OAuth states, desktop sign-in codes and pending account links are stored in the cache backend (Redis/Upstash when configured, memory otherwise).
- Jamendo secrets and provider tokens are never exposed in API responses.
