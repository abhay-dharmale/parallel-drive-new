# PR #35 — Music reliability + latency

Device evidence (solo session, partner not joined): Spotify top-track
tap spun, then "Couldn't Start That Track" (account linked, plan
hidden). YouTube trending: "Could not load trending right now".

## Root causes

### Spotify
1. **Active-device-only Connect** (`SpotifyProvider.getActiveDeviceId`,
   audit R2-2): prepare() accepted only a device Spotify reported
   `is_active`. Spotify installed but not playing ⇒ the phone is an
   *inactive* Smartphone in `/me/player/devices` ⇒ prepare failed ⇒
   generic toast. Fix: select active device as-is; otherwise wake the
   user's own inactive phone/tablet via `PUT /me/player`
   `{device_ids, play:false}` during prepare (pre-armed, so the
   scheduled start is one play PUT). Inactive speakers/TVs/computers
   are never transfer targets; multiple inactive phones resolve only
   via the persisted last-used device, else an actionable
   "Open Spotify" banner (deep-link button + retry).
2. **Cross-match ran before Connect, serially, through the paired
   gate**: Audius search → Audius play → YouTube search, each doomed
   403 in a solo session, pure delay before the real failure. Solo
   Spotify picks are now Connect-first; cross-match (parallel
   Audius/YouTube race, 600ms Audius-preference grace, cached) is the
   fallback for no-device/free/refusal. Paired picks keep
   shared-stream-first (partner may lack Spotify/Premium).
3. **Plan hidden ≠ free**: `product` undefined (Development Mode
   strips it) now attempts Connect and lets Spotify's answer
   classify itself (`PREMIUM_REQUIRED` reason ⇒ premium message
   noting the hidden plan). Known-free fails fast with no lookup.
4. **401s**: every Spotify call now force-refreshes and retries once;
   device-gone (404) rediscovers + transfers + retries once; 429 with
   short Retry-After retries once. All calls timeout-bounded (6s).
   Failures are typed (`PlaybackErrorInfo`) end-to-end.

### YouTube trending/search
1. **Paired-drive gate** (`requireLiveDrive`): browsing required an
   active *paired* session, so solo/waiting always 403'd, rendered
   as a generic connection banner. Browsing now requires auth only;
   pairing still gates sync invites/playback-sharing (session routes,
   partner binding unchanged).
2. **Quota safety without the gate**: shared server cache (trending
   memory 30m / Redis 6h fresh + 7d stale; search 30m / 24h + 7d
   stale), singleflight coalescing, per-user daily cap on *uncached*
   searches (25/day, env-tunable), global daily budget reserve
   (existing, 8000 units), per-user (6/min YouTube) + per-IP rate
   limiters. Cached/stale responses cost zero quota.
3. **Typed errors + stale fallback**: quota / user-quota /
   not-configured / upstream-auth / timeout / network are distinct
   `{error, code, retryable}` responses; stale chart/results are
   served (`X-Music-Cache: stale`) instead of an error banner.
   Previously quota/no-key/upstream all returned `[]`.

### Network resilience
- `musicNet.fetchWithTimeoutRetry`: every music fetch bounded,
  GETs retry once with jittered backoff on network/5xx/short-429,
  4xx final, caller abort propagates.
- `authFetch` bug: passing a cancellation signal silently dropped
  the timeout (every search could hang forever). Signals now combine;
  caller abort ≠ timeout.
- Backend Audius: 15s flat timeout → 6s lists + 1 retry, 8s stream,
  stale fallback, singleflight (incl. stream-URL resolution).
- Client search caches: TTL'd, empty results never cached (a hiccup
  pinned "no results" all session). Error banners retry what failed;
  offline/weak state is named in the Music tab. No eternal spinners:
  every load settles success, typed error, or stale within budget.

## Latency: code-path timing analysis (round-trips, not device-measured)

Assumes ~150–400ms per HTTPS round-trip on mobile data; backend
auth (Supabase getUser) adds one server-side hop per music request.

### Tap → sound, solo Spotify top track
| Path | Before | After |
|---|---|---|
| Cross-match | Audius search + Audius play + YouTube search, serial (3 backend RT, all 403 solo) | skipped (Connect-first) |
| Device | devices GET → fail (inactive phone) | warm-cached devices (tab-open prefetch); transfer PUT only if inactive |
| Play | never reached | play PUT |
| **Total** | **3 wasted RT + failure toast** | **1–2 RT to sound** (transfer+play cold; play only when warm/active) |
| Fallback if Connect unavailable | — | parallel Audius+YouTube search (1 RT), stream URL in payload (no /play RT), prepare |

### Tap → sound, Audius / YouTube
- Audius: unchanged fast path (canonical/pre-resolved URL, immediate
  play); backend list payloads already carry stream URLs.
- YouTube trending tap-to-list: gate 403 → shared cache hit
  (memory/Redis, zero quota) or 1-unit upstream; persisted client
  list paints instantly, stale note instead of banner on refresh fail.
- Search: debounce 250ms kept; backend timeout 30s→7s budget with
  one transient retry; Spotify/iTunes fetches bounded 6s (were
  unbounded).

### Invite → ready → start (paired)
| Stage | Before | After |
|---|---|---|
| Sender prepare vs invite | serial: prepare, then invite | invite broadcasts immediately; prepares overlap (saves sender prepare time, ~0.5–3s typical) |
| Receiver resolution (Spotify pick) | /play/<spotifyId> (bogus) + Audius search + Audius play, serial | parallel cached cross-match (1 RT), Connect fallback |
| Receiver prepare retry | fixed 1200ms | 400ms |
| Clock freshness in ready handler | blocks on 2 serial sample stages if >30s stale | blocks only if missing/>5min (90s background refresh keeps it fresh) |
| Start margin | flat 1000ms, computed *before* awaited getPosition (receiver instant could be past) | per-path 450/750/950ms + capped RTT allowance; instant computed after position read; both timers derive from it |
| Resume margin | flat 600ms | 500ms native/Connect, 700ms YouTube |
| Background-safe candidate resolution | Connect then Audius serial | parallel, preference order kept |

Expected effect: paired start feels ~1–4s sooner in the common case
(overlap + margin + clock), with skew protection unchanged or better
(start instant correctness fix). Solo Spotify goes from guaranteed
failure to 1–2 round-trips.

## Security preserved
Partner identifier validation (sanitizePartnerSong, strict URI/video
id), audioUrl host allowlist in AudiusProvider, partner audioUrl
dropped, sender binding (`isFromPartner`) on invite/ready/start,
Connect transport scoped to started track+device, quota layers above,
forceRefresh cap. No new dependencies, no paid services.

## Device verification needed
1. Solo/waiting: Spotify top track with Spotify app closed-but-installed
   (inactive phone) → transfer + play; with Spotify uninstalled/never
   opened → Open Spotify banner; free account → premium message +
   in-app fallback; hidden-plan Premium → plays.
2. Solo/waiting YouTube trending + search load; airplane-mode search
   settles with network copy; stale chart note after quota/upstream fail.
3. Two-phone paired: invite→start latency + skew (native, YouTube,
   Connect paths), resume skew, partner dismiss → solo start,
   sender prepare failure releases partner.
4. Weak network (throttled): no spinner outlives ~12s; retries settle.
