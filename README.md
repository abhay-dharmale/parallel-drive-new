# Parallel Drive

A privacy-first driving companion for **two drivers**. Pair with a six-character code, see how far apart you are, share a destination or navigate to meet each other, and listen to the same music in sync.

**Android only** for now. Distributed as a signed APK through GitHub Releases.

## Features

- **Pairing code** — one driver creates a drive, the other joins with a six-character code. No account, no sign-up: the app uses anonymous authentication.
- **Proximity** — live distance, direction and gap/ETA to your partner, with honest "last seen" states when their signal drops.
- **Shared destination & meet navigation** — propose a destination, both see routes; navigate to your partner, or via your partner to the destination.
- **Synced music** — Audius catalogue free for both drivers; Spotify and YouTube sync are Pro features. Playback starts together and drift is corrected during the drive. If the host has Pro, the partner rides free.
- **Vibes & quick messages** — one-tap signals (need a break, food stop, etc.) delivered live, never stored.
- **Background drive** — location sharing and music continue with the screen off via a foreground service and persistent notification with transport controls.

## Install

1. Download the latest `parallel-drive-vX.Y.Z.apk` from [Releases](https://github.com/abhay-dharmale/parallel-drive-new/releases).
2. Open it on your phone. Android will ask to allow installs from your browser/file manager — allow it for this install.
3. Verify the SHA-256 checksum published with the release if you want to be sure the file is untouched.
4. Updates: install the new APK over the old one (same signing key, data kept), or use [Obtainium](https://github.com/ImranR98/Obtainium) pointed at this repo for automatic update checks.

## Privacy, honestly

- No account, no email, no phone number. Anonymous authentication only.
- Your exact location is never shown to your partner — they see distance, direction and ETA. Raw coordinates go only to your paired partner's device over a private channel and to your own access-controlled database row; location records are deleted when the drive ends. There is no location history.
- Route calculation uses public OpenStreetMap-community routing servers (OSRM and Valhalla). For your own route your exact start point is sent — that is how a route starts where you are. Your partner's position is rounded to roughly a 110-metre grid before it is ever sent for their route or meet navigation, and only when you ask to view it.
- Map tiles come from OpenFreeMap/OpenStreetMap, which see the map area you view, like any map app.
- Vibes and quick messages are live broadcasts, never saved.
- No ads. No analytics or tracking SDKs in the app.
- Music searches go through our backend to Audius / YouTube / Spotify depending on the source you pick; listening history is not stored by us.

## Known limits

- **No live traffic.** Routes and ETAs come from OpenStreetMap routing without traffic data, so ETAs can be optimistic in congestion.
- **YouTube in background** can be killed by aggressive battery management on some phones; the app migrates playback to a background-safe copy where possible, and Audius playback is natively background-safe.
- **Pro payment is coming via the web.** Spotify/YouTube sync unlocks with Pro; web checkout is being added. The free core (pairing, proximity, destination, meet navigation, Audius music) works without it.
- Two drivers only, Android only, no voice chat.

## Build from source

```bash
# Backend (Node.js + TypeScript + Express, Supabase, Upstash Redis)
cd backend && cp .env.example .env   # fill in your own values
npm install && npm run dev

# Frontend (Expo / React Native)
cd frontend && cp .env.example .env  # fill in your own values
npm install
npx expo start
```

You will need your own Supabase project (schema in `supabase/`, anonymous sign-ins enabled) and Redis instance. Release APKs are built locally with Gradle using a private signing key that is not in this repo.

## Licence

© Abhay Dharmale. All rights reserved. No licence is granted yet — the source is visible for transparency, but reuse, redistribution and derivative works are not permitted without permission. The APK may be downloaded and installed for personal use.
