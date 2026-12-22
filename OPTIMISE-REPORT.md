# OPTIMISE-REPORT — full-codebase review (speed, privacy, security, load, low-network)

- **Branch:** `optimise/full-review` (not merged, nothing committed to `main`)
- **Base:** `1fae4f26` (`origin/main` at start; includes `60944560` / PR #43 and v1.0.34)
- **Tests:** 297 before → **312 after**, all passing (`node --test tests/*.test.js`)
- **Typecheck:** `npx tsc --noEmit` is clean for both `frontend/` and `backend/`
- **Billable changes:** none. No new services, plan changes or quota. Every change keeps the request rate the same or lowers it.

Line references point to the **base commit `1fae4f26`**, where the defect was. Each fix is one commit. Its regression test is in `tests/optimise_full_review.test.js`, under the ID shown.

## Method and scope actually covered

1. **Mapped:** the entry points (`backend/api/index.ts` → `app.ts`, the Express routers, and the RN `AppContext` provider), the hot paths (heartbeat, location broadcast and cadence, music handshake, ticks, clock sync) and the trust boundaries (partner broadcasts, backend request bodies, the RevenueCat webhook, deep links, auth tokens).
2. **Audited in depth:**
   - all backend routes, middleware, Supabase and Redis clients, and the webhook;
   - client auth and `authFetch`, clock sync, the music snapshot/reconnect path, the offline queue, vibe and message receive, and location cadence;
   - a static touch-target scan of every component and screen.
3. **Re-verified, already sound (no change):**
   - location cadence and dead reckoning (PR #42);
   - circuit breaker and backoff;
   - `isFromPartner` sender checks;
   - `safeMediaUrl` SSRF guards;
   - webhook secret, replay and sandbox guards;
   - join atomic claim;
   - route-proposal privacy allowlist;
   - CSPRNG session codes;
   - log redaction of session codes;
   - privacy rounding (untouched);
   - fail-closed entitlement and the production refusal of test-unlock (untouched).
4. **Not exhaustively audited in this pass:** I did not walk every screen state by state. That covers the visual storm-stability items (rotation, keyboard, the long-list scroll-to-end wrapper bounds, and light/dark rendering). Code reading can't verify those honestly, so they are listed under device checks rather than claimed.

## Findings

| ID | Severity | File:line (base) | Issue | Fix (commit) | Evidence |
|---|---|---|---|---|---|
| H1 | **High** | `backend/src/routes/sessions.ts:97,189` · `app.ts:300` | A non-string `displayName`/`code` (e.g. `123`) threw a `TypeError` in `sanitizeDisplayName` **outside** the try block. Express 4 ignores async rejections, so the request hung, the serverless invocation stayed open, and on Render (`render.yaml`) the unhandled rejection kills the process. That is a single-request DoS. Malformed JSON and oversized bodies also surfaced as 500. | `lib/asyncRoutes.ts` wraps every handler on all three routers. `bodyString` coerces body fields. The error handler maps 400, 413 and CORS 403. A process-level `unhandledRejection` logger was added (`5f4e16dd`). | Test H1: sync throws and async rejections reach `next(err)`; error middleware is untouched; `errorStatus` covers 400/413/403/500. |
| H2 | **High** | `sessions.ts:1307` (write) · `sessions.ts:963,990` (read) · `AppContext.tsx:3504` | (a) Partner-supplied `songMetadata` was persisted **verbatim**, up to 1 MB × 60 writes/min, into `session_music_state` **and** `session_music_events`, so DB growth was unbounded. (b) The snapshot projection dropped `id`/`source`/`youtubeVideoId`/`uri`, so `sanitizePartnerSong(s.songMetadata)` **always returned null**. The reconnect and process-restore music catch-up was dead code, and a restored device stayed silent. | `lib/musicMetadata.ts` adds a bounded allowlist on write and returns the identity fields on read (falling back to `song_id`). `parseMusicStateBody` type-checks the scalars (`27d59ed8`). The client is unchanged and still re-validates every field. | Test H2: a 900 KB payload is stored as under 1 KB. The old snapshot shape is rejected by the client validator; the new shape round-trips a YouTube pick end-to-end. |
| H3 | **High** | `frontend/src/services/supabaseClient.ts:170,203,252-253,314` | The anonymous identity was **replaced** whenever a refresh failed for any reason (network blip), `getSession` stalled more than 4s (storage lock → null token → mint), or **any** 401 arrived (clock skew), which triggered a global sign-out and a new user. The user id *is* the drive membership, the RevenueCat `appUserID` (host-paid Pro) and the broadcast sender id. The user silently dropped out of their own drive while `AppContext` kept the old id. | `authIdentity.ts` classifies each case as token, no_session, identity_lost or transient. An identity is minted **only** on first launch or when the refresh token is definitively rejected. A 401 now refreshes the same session first. Auth calls are bounded at 6s (`de9f483c`). | Test H3: classifier truth table, `withTimeout`, exactly one gated `signInAnonymously()` left in the module, and no global sign-out on 401. |
| H4 | **High** | `backend/src/services/supabaseClient.ts:27` · `redisService.ts:141…` | The service-role Supabase client and the Upstash client had **no timeout**. A stalled upstream held invocations open, and the client got a body-less gateway error after its own 8–12s budget. | `lib/timeouts.ts` sets a 7s bounded fetch for every DB, Auth and RPC call (under the 8s client heartbeat budget) and 1.5s on every Redis op, where a miss counts as a cache miss. The server client no longer persists or auto-refreshes a session (`36e4bf31`). | Test H4: a stalled fetch aborts at budget; caller abort propagates; no unbounded `await r.` remains. |
| M1 | Medium | `backend/src/middleware/auth.ts:42,50` | Auth-server outages and timeouts answered **401** (or 500). The client reads 401 as a bad token, so an upstream blip pushed every client into a re-auth storm. | `authFailureStatus` now answers 503 `AUTH_UNAVAILABLE` for retryable errors (`8b1c07ad`). | Test M1. |
| M2 | Medium | `sessions.ts:802` · `AppContext.tsx:1129,4081` | **Clock accuracy:** `/time` stamped only *after* token verification and a two-join DB query, and the client assumed a midpoint, so the offset was biased by half the server processing time. Two devices could disagree by 130 ms with 60 vs 320 ms of processing, a large share of the 300 ms skew target. **Rate:** each sync sent 3 requests every 90s for the whole drive, plus a full sync on every channel resubscribe. | NTP four-stamp exchange: `serverReceivedAt` is stamped before auth and `clockSampleFromExchange` computes the offset and RTT. The membership check runs without joins. The warm-up runs only while the estimator window is empty, then 1 sample per refresh, single-flight. Refresh is 90s with a track loaded, 240s otherwise (inside the 5-min usability bound) (`94707cc9`). | Test M2: the offset error drops from proc/2 to 0 at 60/200/320 ms of processing; RTT becomes network-only; request counts below. |
| M3 | Medium | `sessions.ts:540` | The heartbeat, the highest-volume request, made 3 serial DB round trips, one of them a separate `users` lookup for the partner name. | The names now ride the session select as embeds (`896fa9d5`). | Test M3: one select plus one update; no `users` lookup. |
| M4 | Medium | `AppContext.tsx:4862` | `flushQueuedBroadcasts` drained the queue and dropped any send that failed. Flushes run mid-reconnect, exactly when sends fail, so the queued vibe was lost. | `OfflineQueue.requeue` keeps the original timestamp (the TTL still bounds lateness), never overwrites a newer same-key item, and uses a generation guard so nothing is resurrected after session end (`0ff77a46`). | Test M4. |
| M5 | Medium | `MusicTab.tsx:1867` · `ProPaywallModal.tsx:192,201` · `StatusSheet.tsx:491` | Four 36 dp buttons with no hitSlop: the mini-player play/pause, the paywall −/+ stepper and the note send button. All are under the 44 dp minimum and get used while driving. | `hitSlop` of 4 on each side gives a 44 dp target with zero visual change (`1f8835bb`). | Test M5 is a static scan over all components and screens and now fails on any new offender. |
| M6 | Medium | `AppContext.tsx:3168,3190` | `vibe_sent` and `quick_message` payloads were only type-cast. A non-string `message` reached `<Text>` and crashed the receiver; non-string text made `toLowerCase` throw in the channel callback; length was unbounded. | `sanitizePartnerVibe`: strings only, control characters stripped, emoji ≤16, message ≤120, name ≤30 (`ba769c31`). | Test M6. |

### Lows (listed, not fixed)

| ID | File:line (base) | Issue | Why not fixed now |
|---|---|---|---|
| L1 | `backend/src/middleware/auth.ts:35` | Every authenticated request costs a Supabase Auth `getUser` round trip. At 10,000 drives that is about 60k auth calls/min from heartbeats alone, which is a capacity ceiling and adds latency. | Local JWT verification (JWKS, free) or a short verified-token cache **changes the revocation window**. That is a security/product decision; see Decisions needed. |
| L2 | `redisService.ts` (memory cache 60s) · `sessions.ts` `/route-proposals/active` | The per-instance memory cache can serve a decided proposal as `pending` on another serverless instance for up to its TTL. | The client already re-validates against the decision RPC, so this is cosmetic only. |
| L3 | `AppContext.tsx` heartbeat (20s fixed) | The heartbeat keeps its 20s cadence even while the realtime channel is healthy and the partner is fresh (180/device-hour). | Server-side cleanup thresholds depend on `last_seen`. Stretching the cadence needs a coordinated threshold change, which is a behaviour change. |
| L4 | `routes/sessions.ts` `getUniqueCode` | Up to 10 serial lookups on a code collision. | The probability is negligible at the current code space. |
| L5 | `AppContext.tsx` `SET_LAST_VIBE` ids | `vibe-${Date.now()}` ids collide when two vibes arrive in the same millisecond. | Display-only; the second simply replaces the first. |

## Before/after measures

| Measure | Before | After | Source |
|---|---|---|---|
| Clock-sync requests per device-hour (music loaded) | 120 (3 every 90s) | **40** | Test M2 arithmetic over the shipped constants |
| Clock-sync requests per device-hour (no music) | 120 | **15** | Test M2 |
| Clock-sync requests per channel resubscribe | 3 | **1** (warm window), single-flight | `clockSamplesNeeded` |
| Clock offset error from server processing (symmetric link) | proc/2 (30–160 ms at 60–320 ms) | **0** | Test M2 |
| Inter-device "server now" disagreement (60 vs 320 ms processing) | 130 ms | **0** | Test M2 |
| DB calls per heartbeat | 3 | **2** | Test M3 |
| DB calls per drive-hour from heartbeats (2 devices × 180) | 1,080 | **720** | Derived |
| Same at 10,000 concurrent drives | ~180k/min | **~120k/min** | Derived |
| Max stored `songMetadata` per music write | ~1 MB (body limit), written twice | **<1 KB** allowlist | Test H2 |
| Backend Supabase call timeout | none | **7 s** | `lib/timeouts.ts` |
| Backend Redis call timeout | none | **1.5 s** | `lib/timeouts.ts` |
| Client refresh / anonymous sign-in timeout | none | **6 s** | `supabaseClient.ts` |
| Requests that hang on a malformed body | create/join (any non-string field) | **0**: JSON 4xx/500 | Test H1 |
| Undersized touch targets (static scan) | 4 | **0** | Test M5 |

Renders per tick and payload bytes on the location path were not re-measured. That path was not changed, and the PR #40/#42 coalescing and cadence tests still pass.

## Decisions needed (stopped, not decided)

1. **L1 auth cost at scale.** Choose between local JWT verification against Supabase's JWKS, a 30–60s verified-token cache (bounded by token `exp`), or the current per-request `getUser`. The first two remove about 60k auth calls/min at 10k drives, but a revoked or signed-out token would stay accepted until its `exp` or the cache TTL.
2. **L3 heartbeat cadence.** Stretching to 30–40s while the channel is healthy would cut heartbeat traffic by a third to a half. It requires raising the server-side `last_seen` thresholds together with the cadence.
3. **H3 residual.** When an identity is *definitively* lost (refresh token rejected), `authFetch` still mints a new one, but `AppContext` keeps the old user id until restart. That was the old behaviour too, and it's now rare. A proper fix would route identity changes through `AppContext` (end the drive cleanly and re-bind RevenueCat), which is a product decision about what the user sees.

## Remaining risks

- **H2 revives a code path that was dead.** The reconnect music snapshot (`AppContext` reconcile → `prepareTrack`/`playPreparedAudio`) has effectively never run in production. It mirrors the invite path and validates the same way, but it needs the device checks below before release.
- **Deploy order for H2:** the new backend returns extra snapshot fields, and older clients ignore them. Rows written before deploy stored the client's full `currentSong` verbatim, so they already carry `id`/`source`. The allowlist reads them as-is, and `song_id` is only a fallback for rows with no `id`.
- **M2 is backward compatible:** a client on an old backend falls back to the midpoint math, and an old client ignores `serverReceivedAt`.
- **Static touch-target scan:** it only sees named styles and misses inline sizes. It is a floor, not a proof.

## Device-verification checklist (not verified here)

1. **H2 reconnect music (two devices):** play Audius, kill the receiver app, reopen. Expect it to restore within a few seconds at the right position. Repeat with YouTube and with Spotify (cross-match). Also kill the **host** and reopen; playback must not double-start.
2. **H2 paused restore:** pause, kill the receiver, reopen. Expect it to stay paused at the same position.
3. **H3 identity:** in airplane mode for more than 1 hour (token expired), turn the network back on mid-drive. The same drive must continue (no 403s, the partner still sees you) and Pro stays intact. Also set the phone clock 10 min fast and confirm the drive continues.
4. **H3 first launch:** after a fresh install or cleared storage, an anonymous user is still created normally.
5. **M2 start skew:** on Wi-Fi and on throttled 3G/EDGE, invite → start skew across 10 starts should be under 300 ms on a good link. `clock_synced` logs should show `rtt` much lower than before (network-only).
6. **M1/H4 under outage:** block `*.supabase.co` on the network mid-drive. The UI should show weak/offline honestly, heartbeats should back off, nothing should freeze, and it should recover when unblocked with no identity change.
7. **M4 vibes:** toggle airplane mode, send 3 vibes, restore within 60s. All arrive once; none arrive after 60s, and none leak into a new drive.
8. **M5:** tap the mini-player play/pause, paywall −/+ and note send at their edges. Each should hit, with no visual size change in light or dark mode.
9. **M6:** send long notes (80 chars) and names. Receiver layout should not overflow on a small screen in light or dark mode.
10. **Storm stability (not changed in this pass, still needs device sign-off):**
    - rapid tab switches;
    - rotation;
    - keyboard open/close in the note field;
    - partner killed mid-drive;
    - GPS loss;
    - background → foreground;
    - process death and restore;
    - scroll reaching the last row in Music lists on small screens.

## Commits

```
5f4e16dd fix(backend): route async handler failures to the error handler
27d59ed8 fix(music): bound stored song metadata and keep track identity for reconnect
de9f483c fix(auth): never replace the anonymous identity on a transient failure
36e4bf31 fix(backend): bound every Supabase and Redis call with a timeout
8b1c07ad fix(auth): answer 503, not 401, when token verification is unavailable
94707cc9 fix(music): NTP four-stamp clock sync with fewer requests
896fa9d5 perf(backend): fold heartbeat partner-name lookup into the session read
0ff77a46 fix(network): requeue vibes/messages whose flush send fails
1f8835bb fix(ui): extend four 36dp buttons to a 44dp touch target
ba769c31 fix(vibes): validate partner vibe/message payloads before render
```

---

## Post-PR #45 pass (branch `fix/post-pr45-hardening`)

Base: `2881cad7` (main after PR #45). Baseline: 317/318 tests (1 CRLF failure). After: 335/335, backend + frontend `tsc --noEmit` clean.

| # | Severity | Issue | Fix | Test |
|---|---|---|---|---|
| A | High | `pr45_fixes` regex failed on CRLF checkouts | normalise `\r\n` in the source reader | suite itself |
| B1 | High | Backend auth verify could take 14.25s (> client 12s), so the client never saw the JSON 503 | 4s per attempt, 8.5s total; skip retry if it can't fit | `post_pr45_hardening` B (hung getUser, budget) |
| B2 | High | `authFetch` 401↔503 retries one-way; 22.4s worst case | one policy loop (`requestRetry.ts`), ≤1 refresh + ≤1 AUTH_UNAVAILABLE retry in any order, 20s overall deadline | B policy/deadline |
| B3 | Medium | Destination's `'abort'` check dead; Join showed different copy and crashed on non-JSON 5xx | shared `transientFailureCopy()` | B copy |
| C | Medium | 🍴/🌙 vibes played the generic sound | exhaustive `VIBE_SOUND_CATEGORY` in `vibes.ts` | C |
| D1 | Medium | Stop racing a new drive killed its background task; superseded stop returned before task was dead (F3) | serialised background ops; only a newer *started* drive skips a stop | D race tests (fail on old code) |
| D2 | Medium | Background end chain could clear a newer drive's stored context | `clearActiveSession(expectedSessionId)` | D scoped clear |
| D3 | Low→Medium | App kill after End Drive lost PATCH /end and could restore the ended drive | durable pending-end marker, re-sent on launch, blocks restore | D pending end |

### Decisions needed
- **Two break vibes:** `needBreak 🌙 "Need Break"` (StatusSheet) and `break 🚻 "Break"` (VibeBar More). Both now play the same break chime. Unify or keep both? (product call; not changed)
- **Faster auth (not done, needs sign-off):** caching verified tokens per warm instance for ≤60s would cut one Supabase Auth call per request, but a revoked session would stay valid for up to 60s. That's a security trade-off.

### Device checks (not verified here)
1. Cold start (backend idle ≥15 min) → Start driving succeeds first tap; if not, the copy reads "please tap Start driving again".
2. End Drive → immediately Start a new drive → lock the phone; partner still sees updates (background task alive).
3. End Drive → force-stop the app within 1s → relaunch: lands on Home, not the old drive; partner sees the drive end.
4. Partner sends 🍴 and 🌙 → break chime, not the generic cue.
5. Map attribution pill legible on the rounded corner in Dark/Light/Mono/Bright.

### Remaining risk
- The old drive's `unloadAudio()` in the end chain could unload music if a new drive loads audio within ~1s of ending. Very unlikely (it needs a partner join); not changed.
