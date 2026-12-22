# HARDEN-REPORT-2: full review (privacy, security, speed, UX)

- **Branch:** `harden/full-review-2`, based on `main` at `c8f0bb6a` (v1.0.37/60). Not merged, no release.
- **Tests:** 387 before → **402 after**, all passing (`node --test tests/*.test.js`). The new regression tests are in `tests/harden_review_2.test.js`, under the IDs below.
- **Typecheck:** `npx tsc --noEmit` is clean for both `backend/` and `frontend/`.
- **Billable:** none. No new services, quota or Actions/EAS runs. The one perf change *removes* requests.
- **Secrets:** none printed or committed. The history sweep (below) is reported by variable name only.
- Line numbers refer to this branch unless marked *base*.

## Deploy notes (read before merging)

1. **Behaviour change (P1):** the backend now refuses new orders and the checkout page unless `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` **and** `RAZORPAY_WEBHOOK_SECRET` are all set and the kill switch is on. If Vercel currently has keys but no webhook secret, the paywall will say "not available yet" instead of taking money it can't grant.
2. **Apply `supabase/migrations/20261223_razorpay_env_isolation.sql`** before go-live. It is safe to apply now; the signature and grants are unchanged.
3. Redeploy the backend after merging. No env changes are needed beyond (1).

## Findings

Fixes are listed by severity. Each one has a commit and a regression test.

| ID | Sev | Where | Attack / failure path | Fix |
|---|---|---|---|---|
| P1 | **High** | `backend/src/routes/razorpay.ts` `/order` (base :74-89) and `/checkout` (base :244-253) | **Half-configured deploy:** the order route checked only the key pair. With the key set but `RAZORPAY_WEBHOOK_SECRET` unset, orders were created and Razorpay captured the money. Every webhook then answered 503 (`razorpay.ts` base :356), so Pro was never granted, and Razorpay stops retrying after its retry window. The kill switch also left the checkout page payable for orders created earlier. | `razorpayReadiness()` (`lib/razorpay.ts`) requires the kill switch on, a valid key pair and the webhook secret. Both `/order` and the checkout page use it (`1279c315`). Test **P1**. |
| P2 | **High** | `services/proAccess.ts` `entitlementRow`; `apply_razorpay_payment` (`20261222_razorpay_payments.sql:114`) | **Test grants survive go-live:** test-mode payments are free (Razorpay's public `success@razorpay`). Any user of the public build could buy a "Yearly" test pass while test mode ran with enforcement on. That row (`environment='test'`) stayed Pro after the switch to live keys, and a later live purchase *stacked on top* of the free test days. RevenueCat already blocks SANDBOX in production; the Razorpay rail had no equivalent. | Readers ignore `environment='test'` rows once the live key is configured (`entitlementHonouredInMode`). Migration `20261223` makes a live grant start from now instead of the test expiry (`64d02ce0`). Test **P2** (reader and migration). |
| P3 | Medium | `services/proAccess.ts` `ownProStatus` (base :165) | **Stale "not Pro" while polling:** the webhook's `invalidateProCache` only clears the instance it ran on. `/status` polls often land on another warm Vercel instance, whose 60s cache (including a cached *null* row) answered `isPro:false`. The app polls for 30s and then shows "pending", so a paid user could see a false pending state. | `ownProStatus` always reads the DB, and it also clears the instance's stale gate cache when Pro is found. Cost is bounded by the 60/min status limiter (`64d02ce0`). Test **P3** (the second poll sees the grant; the gate path stays cached). |
| P6 | Medium | `frontend/src/services/purchaseService.ts` (base :627) | **False pending on Android:** on Android, `openBrowserAsync` resolves as soon as the Custom Tab *opens* (`expo-web-browser` returns `type:'opened'`). The 15×2s poll therefore ran while the buyer was still typing a UPI id and ended in "Payment is still being confirmed" mid-payment. | `openAuthSessionAsync(url, 'paralleldrive://payment-return')` waits for the redirect or the tab closing. A deep-link status always wins over "closed". A tab closed without a redirect gets honest copy (see UX list) (`7006e93c`). Test **P6**. |
| P4 | Medium | checkout page and `/join` page (`app.ts`) | **Clickjacking:** neither HTML page sent `X-Frame-Options`/`frame-ancestors`, so a third-party page could frame the auto-opening Pay page. There were also no baseline headers, and `x-powered-by` was on. | Checkout: `X-Frame-Options: DENY` and `frame-ancestors 'none'` (Checkout.js frames *inside* the page still work). Join: strict CSP (`default-src 'none'`, inline style/script only, the page is self-contained). Global: `nosniff`, `Referrer-Policy: no-referrer`, `x-powered-by` off (`1279c315`, `6184c66c`). Test **P4**. |
| P5 | Low | `middleware/rateLimit.ts` | The Razorpay webhook shared RevenueCat's `webhookLimiter` bucket, so a flood or RevenueCat burst from the same egress IP could make Razorpay retries hit 429. | Separate `razorpayWebhookLimiter`, same 120/min/IP shape (`1279c315`). Test **P5**. |
| A1 | Low | `RootNavigator.tsx` `extractSessionCodeFromUrl` (base :62) | The `?code=` branch accepted any 6 characters (e.g. `<svg/>`) and prefilled the Join screen and the notification text. React Native renders it as text and the backend rejects it, so this was an inconsistency rather than an exploit. | Same `[A-Z0-9]{6}` check as the path branch (`1ef62944`). Test **A1**. |
| U1 | Low (privacy honesty) | `PrivacyDisclosureModal.tsx` §2 | The disclosure listed routing and tile providers but **not** destination search (Photon/komoot, Nominatim), which receives the query plus a ~1 km rounded area. | One sentence added. The test pins the claim to the code's rounding (`876cd3b1`). Test **U1**. **This is a copy change: please review.** |
| S1 | Perf | `AppContext.tsx` heartbeat poll | The persisted partner-location SELECT ran on every 20s heartbeat even while broadcasts arrived, and in that state it could never change anything. | Skipped while an accepted partner broadcast arrived less than 25s ago (above the 15s cadence ceiling), using the **local** receipt clock so a skewed partner clock can't suppress the fallback (`915eb9a8`). Test **S1**. |
| T1 | Test gap | `scripts/idor-test/` | The IDOR script didn't cover the payment tables or RPCs, and its README stopped at migration `20261219`. | C (outsider) now attempts select/insert/update on `razorpay_orders`/`payments`/`refunds`, calls `apply_razorpay_payment`/`apply_razorpay_refund` and probes `/status` for an unowned order. The README lists migrations 12–14 (`1b3ebbe8`). It needs a staging run (below). |

### Checked and confirmed sound (refuted or holding)

**Payments**
- Webhook HMAC is over the raw body, hex-shape gated and compared with `timingSafeEqual` (`lib/razorpay.ts:111-125`). The raw parser is mounted before `express.json` (`app.ts`).
- Replay and double-fire (`order.paid` + `payment.captured`) grant once: advisory lock plus status check in the RPC.
- The grant is bound to our order row, with exact paise, INR, captured status and matching notes user/plan (`decideCapturedPayment`).
- Order enumeration: `/status` returns 404 for unowned orders. The checkout page shows only the plan and price for a valid id, and Razorpay order ids are not sequential.
- Checkout XSS: `order_id` is regex-gated (`^order_[A-Za-z0-9]+$`), the key id is regex-gated, and the plan title is a server constant. The deep-link return never unlocks anything.
- Logs carry status codes and reasons only. No card/UPI data is stored (the migration test pins this).
- Refunds: pro-rata, idempotent on refund id, and refund-before-capture blocks the grant.
- Event-time skew is clamped to now+5min.

**Realtime sender binding:** all 20 broadcast handlers in `AppContext.tsx` (lines ~1537–3239) drop non-partner senders (`isFromPartner` or `requestingUserId === partnerId`). Vibes and messages are throttled on receive.

**Location**
- Partner points are rounded to 3 decimals (~110 m) before routing (`routingService.ts:269,714-722`).
- The search bias is rounded to 2 decimals (~1.1 km) (`geocodingService.ts:106,189`).
- No coordinate logging was found in frontend `console.*` calls.

**Storage, backup and the Android manifest**
- Supabase auth is in SecureStore, chunked (`supabaseClient.ts:31`).
- AsyncStorage (`RKStorage`) is excluded from cloud backup and device transfer.
- Only `MainActivity` is exported (launcher, `paralleldrive://`, verified App Link `/join`). The audio service is `exported=false`.
- `usesCleartextTraffic` is not set.

**WebView:** the YouTube player `originWhitelist` is restricted to our origin and YouTube origins. There is no Spotify WebView, and checkout is a Custom Tab, not a WebView.

**Dev and debug surfaces:** VisualReview/Preview is compiled in only under `__DEV__` (`RootNavigator.tsx:20,359`). There are no debug routes in the backend. The error handler returns generic messages.

**Prior fixes still present:** H1 `asyncRoutes`, H3 `authIdentity` (one gated `signInAnonymously()`), H4 `timeouts`, H2 `musicMetadata`, B2 `requestRetry`, the RevenueCat SANDBOX guard and `timingSafeEqual`.

**Secrets and history sweep (report only)**
- `0d8955ac` removed `SUPABASE_SERVICE_KEY`, `SUPABASE_URL`, `UPSTASH_REDIS_TOKEN` and `UPSTASH_REDIS_URL` from `backend/.env.example`. The removed values were 8-character placeholders, not real keys (checked by length and shape, not printed).
- `frontend/.env` was tracked from `9808109c` to `14e5ccc6`. It held `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY` and `EXPO_PUBLIC_API_URL`, all public by design.
- `frontend/google-services.json` is committed. It contains a Firebase client API key, which is public by design. Confirm it is restricted to the Android package and SHA in the Google Cloud console.

**`EXPO_PUBLIC_*` audit:** API/routing/Valhalla URLs, Supabase URL and anon/publishable key, RevenueCat public SDK keys, Spotify client id and `PRO_TEST_UNLOCK`. None of these is secret. `PRO_TEST_UNLOCK` is backend-refused in production (unchanged).

**Supply chain (lockfile reading only)**
- Frontend: 766 packages; backend: 162.
- Every package resolves from `registry.npmjs.org` and has an integrity hash.
- The only production install script is `fsevents` (macOS-only, never runs on Android or Vercel).
- Deprecated transitive packages: `glob`, `inflight`, `rimraf` (build tooling).
- No typosquat-looking names.

## Proposed, not applied (needs a decision from Abhay)

| ID | Item | Evidence | Recommendation |
|---|---|---|---|
| D1 | **APK size: 64.1 MiB of 137.8 MiB is emulator-only code** | Measured from `app-release.apk` (v1.0.36 build): lib/x86_64 32.3 MiB, lib/x86 31.8, arm64-v8a 30.5, armeabi-v7a 21.5, dex 14.5 (39.7 raw), assets 4.3. | Release with `-PreactNativeArchitectures=armeabi-v7a,arm64-v8a`. By arithmetic on the measured sizes that gives about **73.7 MiB**, or about **52 MiB** arm64-only (still to be measured on a real build). Keep x86_64 for emulator/debug builds. Alternative: ABI `splits` plus a universal APK. This changes the GitHub release asset, so it is your call. |
| D2 | R8 minify/shrinkResources are off (`gradle.properties` unset → `build.gradle:70,134`) | dex is 39.7 MiB raw / 14.5 stored | Enabling R8 could save several MiB but risks reflection breakage (RevenueCat, MapLibre, expo modules). It needs a device regression run first, so it is not done blind. |
| D3 | **Test mode in the public build** | With `RAZORPAY_WEBHOOK_SECRET` set in test mode, anyone can unlock Pro using the public test UPI ids. P2 removes those grants at go-live, but until then it is free Pro. | Run the test-mode E2E against a staging backend, or keep the test window short. |
| D4 | Per-instance in-memory rate limits (join 15/min/IP, orders 10/min/user, webhook) | `express-rate-limit` default memory store, so each warm Vercel instance has its own bucket. | Join-code space is 36⁶ ≈ 2.2B against a 2h waiting window, so this is acceptable at current scale. A Redis store would add Upstash commands per request (quota), so it is not done. |
| D5 | Refund/expiry propagation to music gates on *other* instances is ≤60s | `CACHE_TTL_MS = 60_000` in `proAccess.ts` | Acceptable. Lowering it to 15–30s quadruples entitlement reads on the gate path. |
| D6 | Live purchases are not capped in total stacked length | Yearly×3 = 3 years | Paid days belong to the buyer, so no cap is applied. Revisit if abuse appears. |
| D7 | Checkout.js is loaded without SRI | Razorpay serves an unversioned script | Not fixable on our side; CSP framing is locked instead. |
| D8 | Still open from earlier reports | | Two break vibes (🌙/🚻); verified-token cache (L1); heartbeat cadence (L3); H3 identity-loss rebind through `AppContext`. |
| D9 | Hygiene | `@gorhom/bottom-sheet` and `@expo-google-fonts/*` are not imported anywhere (not in the APK, since JS is tree-shaken). `reverseGeocode()` in `geocodingService.ts` is unused. | Remove when convenient. This needs an `npm install`, so it was not done here. |

## Performance

| Measure | Before | After | Source |
|---|---|---|---|
| Partner-row SELECTs per healthy drive-hour (2 devices × 180 heartbeats) | 360 | **0** | Test S1 over the shipped constants (20s heartbeat, 25s gate, 15s cadence ceiling) |
| Same at 10,000 concurrent healthy drives | ~60k/min | **0** | Derived |
| Fallback poll start after total broadcast loss | next heartbeat | ≤ one extra heartbeat (≤20s) | Reasoned from the gate. The disconnect check is unchanged. |
| `/status` sees a webhook grant from another instance | up to 60s (cache TTL) | next poll (≤2s) | Test P3 |
| DB reads per `/status` call | 0–1 (cached) | 1 | Bounded by 60/min/user, ≤15 per purchase |
| Checkout poll window starts (Android) | when the tab **opens** | when checkout **returns or closes** | `expo-web-browser` source: `openBrowserAsync` → `{type:'opened'}` |
| APK composition | 137.8 MiB, 46.5% emulator ABIs | unchanged (D1 proposed) | Measured |

These were **not re-measured** in this pass, because the code is unchanged and they need a device:
- cold start and first Start tap;
- join/create time;
- music start latency and skew;
- puck smoothness and scroll jank.

The existing PR #40–#45 perf tests still pass.

## UX

**Applied (flagged as copy/flow changes):**
1. Checkout return (P6): the app waits for the browser to return before judging the result. New copy appears when the tab is closed without a redirect: *"Checkout closed. If you completed a payment, Pro unlocks once our server confirms it — tap Restore purchases in a minute."*
2. Paywall when payments are half-configured (P1): this shows the existing *"Pro payments are not available yet."* (no new copy), and the checkout page shows *"…Nothing was charged."*
3. Kill switch on an old checkout link: *"Pro payments are paused right now. Nothing was charged. Existing Pro stays active."*
4. Privacy disclosure gets one new sentence about place search (U1).

**Needs Abhay's decision (not changed):**
- D1 APK split or ABI filter (changes the release asset).
- Accessibility: a static count found pressables with fewer `accessibilityLabel`s than pressables in `MusicSearchScreen.tsx` (6 vs 1), `ProPaywallModal.tsx` (11 vs 6) and `MusicCard.tsx` (6 vs 3). Many wrap visible text, which TalkBack reads, so a TalkBack pass should decide which need labels rather than adding them blind.
- Two break vibes (carried over).

## Coverage

**Checked:**
- All 7 hunt areas at code level: payments line by line; every broadcast handler; manifest, backup and storage; WebView; env and history; lockfiles; heartbeat poll and request counts.
- The measured APK.

**Not checked:**
- No live IDOR run (it needs the staging stack; the script was extended).
- No device runs.
- No network advisory lookups (by rule).
- No contrast measurement on screens (needs rendering).
- Session cleanup cron correctness was not re-audited beyond PR #45/#49.
- Spotify cross-match internals were not re-read.
- iOS was out of scope.

## Device and staging checks for Abhay

1. **P6 checkout (Android):** open the paywall, pick Trip 3-day, and type slowly in the UPI step for 45s or more. The app must not show "still being confirmed" while you're still on the page. Then pay with `success@razorpay`: the tab closes and Pro unlocks within a few seconds.
2. **P6 cancel and close:** dismiss the Razorpay modal and expect "Checkout cancelled". Separately, press the tab's X or Back without paying and expect the "Checkout closed…" copy after about 4s, with nothing granted.
3. **P6 UPI app hand-off:** pay via the GPay/PhonePe intent and return. Pro unlocks; there is no false "closed" state, because the deep link wins over the tab closing.
4. **P1:** on staging, unset `RAZORPAY_WEBHOOK_SECRET` and redeploy. The paywall says "not available yet", and an old checkout link shows "not available yet. Nothing was charged." Restore the secret afterwards.
5. **P2 (staging):** grant via a test payment, then switch `RAZORPAY_KEY_ID` to an `rzp_live_` value (no payment needed). `/status` should read not Pro. Apply migration `20261223` first.
6. **P4:** `curl -I` the `/join/ABC123` and checkout URLs. The headers should include `X-Frame-Options: DENY` and the CSP, and the join page should still copy the code and open the app.
7. **S1:** run a 10-minute two-phone drive. The partner puck stays live. Then put the partner in airplane mode for 60s and bring it back; the puck recovers as before.
8. **IDOR:** run `scripts/idor-test/run.js` against staging with migrations 12–14 applied. All checks should pass.
9. **A1:** opening `paralleldrive://join?code=KE8VFN` still prefills the code.

## Commits

```
1279c315 fix(payments): never take money a webhook can't grant; frame-proof checkout
64d02ce0 fix(payments): test-mode grants stop counting once live; fresh /status
6184c66c fix(security): baseline response headers; lock down the join page
7006e93c fix(paywall): poll after checkout returns, not when the tab opens
1b3ebbe8 test: HARDEN-2 regression tests; IDOR script covers payment tables/RPCs
915eb9a8 perf(location): skip the heartbeat's partner-row SELECT while broadcasts flow
876cd3b1 fix(privacy): disclosure names the destination-search providers
2380b4e2 test: HARDEN-2 S1 poll gate and disclosure accuracy
1ef62944 fix(deeplink): validate ?code= join links like the path form
```
