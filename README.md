# Vira Music API

Standalone, production-oriented music API for Vira.

## Stack
- Node.js + TypeScript + Fastify
- Prisma + PostgreSQL
- Redis (optional, in-memory fallback)
- Lavalink v4 (existing node)
- Jamendo + MusicBrainz + Cover Art Archive providers

## Setup
1. Copy `.env.example` to `.env` and fill real values.
2. Install deps:
   ```bash
   npm install
   ```
3. Generate Prisma client:
   ```bash
   npm run prisma:generate
   ```
4. Run migrations (requires PostgreSQL):
   ```bash
   npm run prisma:migrate
   ```
5. Build:
   ```bash
   npm run build
   ```
6. Start:
   ```bash
   npm start
   ```

## Dev
```bash
npm run dev
```

## PM2 (Ubuntu VPS)
```bash
npm ci
npm run prisma:generate
npm run prisma:migrate
npm run build
pm2 start ecosystem.config.cjs
pm2 save
```

## Health / Docs
- Health: `GET /api/v1/health`
- Providers: `GET /api/v1/providers/status`
- Swagger: `/docs`

## Notes
- Lavalink password is read from `LAVALINK_PASSWORD` env only.
- Jamendo secret is never exposed by API responses.
- Do not commit `.env`.
- Lavalink node must be Lavalink v4 (this API uses `/v4` REST/WebSocket).
- Search falls back across providers; Jamendo provides playable authorized audio URLs when available.
- MusicBrainz/Cover Art Archive are metadata/artwork sources (not audio streaming).