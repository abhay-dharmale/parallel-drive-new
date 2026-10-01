# Parallel Drive

A privacy-first real-time driving companion app. Two drivers share proximity data (distance, direction, ETA — **not exact GPS**) and sync music while driving.

---

## Project Structure

```
parallel drive/
├── backend/          Node.js + TypeScript + Express
├── frontend/         Expo (React Native SDK 52)
├── supabase/
│   └── schema.sql    Run this in Supabase SQL Editor
└── design.md         Design system spec
```

---

## Prerequisites — Manual Setup Required

### 1. Supabase Project
1. Go to [supabase.com](https://supabase.com) → New Project
2. SQL Editor → paste contents of `supabase/schema.sql` → Run
3. Dashboard → Database → Replication → enable `public.sessions` and `public.session_locations`
4. Dashboard → Authentication → Enable **Anonymous sign-ins**
5. Copy: **Project URL** and **anon key** (Settings → API)
6. Copy: **service_role key** (for backend only — never put this in the app)

### 2. Upstash Redis
1. Go to [upstash.com](https://upstash.com) → Create Database (free tier, select region closest to your Render server)
2. Copy: **UPSTASH_REDIS_URL** and **UPSTASH_REDIS_TOKEN** from the console

### 3. Audius Music API
Parallel Drive uses Audius for music search and direct audio streaming instead of running a `yt-dlp` extraction process for every track. Audius currently documents a free API plan with 10 requests/second and 500,000 requests/month. Set `AUDIUS_API_KEY` in the backend environment; the mobile app never receives a bearer token.

Only Audius tracks marked streamable, with stream access and without an access gate, are exposed to the app. This keeps the music picker aligned with the free-to-stream requirement. The provider is kept behind `/api/music/*`, so it can be replaced later without rewriting the player or sync protocol.
### 4. Deploy Backend to Render.com
1. Push code to GitHub
2. [render.com](https://render.com) → New Web Service → connect your repo → select `backend/` as root
3. **Build command:** `npm install && npm run build`
4. **Start command:** `npm run start:prod`
5. **Environment variables** (add all from `backend/.env.example`):
   ```
   SUPABASE_URL=https://your-project.supabase.co
   SUPABASE_SERVICE_KEY=your-service-role-key
   UPSTASH_REDIS_URL=rediss://...
   UPSTASH_REDIS_TOKEN=...
   PORT=3000
   NODE_ENV=production
   ALLOWED_ORIGINS=exp://your-ip:8081
   ```

---

## Local Development

### Backend
```bash
cd backend
cp .env.example .env
# Fill in .env values
npm install
npm run dev
```

### Frontend
```bash
cd frontend
cp .env.example .env
# Fill in .env values
npx expo install       # installs all deps
npx expo start         # scan QR with Expo Go app
```

**Test on a real device** — location permissions do not work in the iOS simulator.

---

## Environment Variables

### Backend (`backend/.env`)
| Variable | Description |
|---|---|
| `SUPABASE_URL` | Your Supabase project URL |
| `SUPABASE_SERVICE_KEY` | Service role key (server-only, never expose) |
| `UPSTASH_REDIS_URL` | Upstash Redis URL (starts with `rediss://`) |
| `UPSTASH_REDIS_TOKEN` | Upstash Redis access token |
| `PORT` | Port to listen on (Render sets this automatically) |
| `ALLOWED_ORIGINS` | Comma-separated allowed CORS origins |
| `AUDIUS_API_KEY` | Optional Audius API key |

### Frontend (`frontend/.env`)
| Variable | Description |
|---|---|
| `EXPO_PUBLIC_SUPABASE_URL` | Your Supabase project URL |
| `EXPO_PUBLIC_SUPABASE_ANON_KEY` | Supabase anon/public key |
| `EXPO_PUBLIC_API_URL` | Your Render backend URL |

---

## Architecture Overview

```
Device A (Driver 1)                    Device B (Driver 2)
    │                                       │
    │── supabase.auth.signInAnonymously() ──│  (silent, no login screen)
    │                                       │
    │── POST /api/sessions/create ─────────▶│
    │   ← { sessionId, code, userId }       │
    │                                       │
    │── subscribe channel: session:{id} ────│──── subscribe same channel
    │                                       │
    │   listen: postgres_changes            │── POST /api/sessions/join
    │   sessions table UPDATE               │   body: { displayName, code }
    │   (waits for partner_id to be set)    │
    │                                       │
    │◀── PARTNER_CONNECTED event ───────────│
    │    (fetches partner display_name)     │
    │                                       │
    ├── location tracking starts (5s) ──────┤── location tracking starts
    │   broadcast: location_update          │
    │                                       │
    │◀── partner's location_update ─────────│
    │    calculateProximity() locally       │
    │    → distance, direction, ETA         │
    │    (raw coords NEVER shown on screen) │
    │                                       │
    ├── Music: search → GET /api/music/search?q=
    │         play   → GET /api/music/play/:videoId
    │         yt-dlp extracts audio URL     │
    │         Redis caches for 5 hours      │
    │                                       │
    ├── broadcast: music_play ─────────────▶│
    │   { songId, positionMs, ... }         │
    │                                       │
    │        (auto-sync: fetch URL + seek)  │
    │        (ask mode: show banner)        │
```

---

## Privacy Design

- **No exact coordinates displayed** — only distance (km), compass direction, ETA
- **Raw coords stored** in `session_locations` table with RLS: only you can write your own row
- **Auto-deleted** on session end + pg_cron cleanup after 10 minutes
- **Supabase anonymous auth** — no email/phone required, JWT secures all API calls
- **UUID session IDs** — not guessable; channel names are not enumerable
- **Backend uses service key** only for session CRUD — client uses anon JWT for everything else

---

## Key Technical Decisions

| Decision | Reason |
|---|---|
| Audius direct streaming | Avoids per-play media extraction and lets phones stream directly from the music provider |
| Supabase Realtime Broadcast | No extra Socket.IO server needed; Supabase WebSocket is included |
| 5-second location interval | Battery + data efficiency; continuous GPS streaming is unnecessary |
| 500ms debounce on music search | Limits redundant provider searches on slow/mobile networks |
| Redis cache stream URLs 5min | Reduces repeat stream-resolution latency without keeping provider URLs stale for too long |
| Playback clock correction | 3-second sync ticks compensate for network jitter without constant seeking |
| Anonymous Supabase auth | No friction login; real JWT enables RLS security |


## Performance & resilience notes

- Realtime location broadcasts stay on the hot path; database persistence is throttled to once every 15 seconds.
- Backend API requests and geocoding calls have bounded timeouts so poor connectivity does not leave the UI spinning forever.
- Audius audio is streamed directly to the device rather than proxied through Render.
- Playback waits for the native audio player to become ready before applying a sync seek.
- Auto-sync sends a lightweight playback clock every 3 seconds and corrects only meaningful drift.
- A joining/reconnecting driver can request the current music state instead of waiting for the next song change.
