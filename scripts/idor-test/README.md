# IDOR / BOLA test — Parallel Drive (staging only)

Two-driver + group + outsider authorization test. It creates anonymous
users **A** (creator) and **B** (partner) who share a live drive, plus
**C**, an outsider who knows the session/proposal/user IDs but is not a
participant, and **D**, the outsider for the Phase 2 group session, and then tries to read, write, end, join, decide, and
broadcast into that drive as the wrong user — through the backend API,
directly against Supabase tables/RPCs (what a modified client could
attempt), and on the private realtime channel. Unauthenticated and
anon-key-only access are checked too. Legitimate-participant positive
controls run first, so a "denied" result can't be a broken staging
setup in disguise. Post-end checks verify ex-participants lose access
when the drive ends.

> **Production must NEVER be tested against.** The script fails closed:
> it refuses production hostnames, preview deployments of the
> production projects, the production Supabase project, and unset env
> before making any network call (exit code 2, nothing contacted).
> That guard is a safety net, not permission to be careless — only
> ever point it at a throwaway staging stack you created for this.

## What you need to create (one-time, ~15 min, free tier is fine)

### 1. Throwaway Supabase project

Create a **new** Supabase project used only for this test (never the
production project, never one holding real data). Then:

1. **Authentication → Sign In / Providers → Anonymous**: enable
   "Allow anonymous sign-ins" (the app and this test sign in
   anonymously).
2. **SQL Editor**: run these files from this repo, **in this order,
   once each**, on the fresh project:
   1. `supabase/schema.sql`
   2. `supabase/migrations/20261104_music_sync_and_route_proposals.sql`
   3. `supabase/migrations/20261121_indexes_and_optimizations.sql`
   4. `supabase/migrations/20261123_destination_columns.sql`
   5. `supabase/migrations/20261202_waiting_window_2h.sql`
   6. `supabase/migrations/20261203_security_hardening.sql`
   7. `supabase/migrations/20261209_sessions_realtime_publication.sql`
   8. `supabase/migrations/20261212_cleanup_cron.sql`
      (needs the `pg_cron` extension — Database → Extensions; the file
      fails loudly with instructions if it is missing. The test does
      not depend on the cron job itself, but apply it so staging
      matches production.)
   9. `supabase/migrations/20261212_cleanup_function_fix.sql`
   10. `supabase/migrations/20261212_location_write_policies.sql`
   11. `supabase/migrations/20261219_pro_entitlements.sql`
   12. `supabase/migrations/20261222_pro_entitlement_hardening.sql`
   13. `supabase/migrations/20261222_razorpay_payments.sql`
   14. `supabase/migrations/20261223_razorpay_env_isolation.sql`
   15. `supabase/migrations/20261227_session_participants.sql`
   16. `supabase/migrations/20261227_session_participants_phase2.sql`

   Do **not** run `supabase/local_test_setup.sql` (a plain-Postgres
   mock) on Supabase. The `v5_*`/`v6_*` files are production
   verification queries, not staging setup.
3. **Database → Replication**: confirm `public.sessions` and
   `public.session_locations` are in the `supabase_realtime`
   publication (schema.sql adds them; the test's postgres_changes
   positive control fails if they are missing).
4. Note the project URL and the **anon/publishable** key
   (Project Settings → API). Optionally also the **service_role /
   secret** key — used only to seed one `pro_entitlements` row and to
   delete test data afterwards. Treat it like a password; it is read
   from env only and never printed.

### 2. Local backend pointed at staging

Run the backend locally against the throwaway project (simplest and
safest — no deploy, nothing billable):

```bash
cd backend
npm install
SUPABASE_URL=https://<throwaway-project>.supabase.co \
SUPABASE_SECRET_KEY=<staging service_role/secret key> \
PORT=3000 \
npm run dev
```

Notes:

- Do not set `REVENUECAT_WEBHOOK_SECRET` (the webhook checks accept
  the resulting fail-closed 503), and no YouTube/Audius/Redis keys are
  needed — the test never calls music upstreams.
- A separately deployed staging backend also works, but name its
  project something other than the production names: the guard
  refuses any hostname whose first label is `parallel-drive-new` or
  `parallel-drive-backend`, on any domain, plus their Vercel/Render
  preview hostnames. `parallel-drive-staging…` is fine.

### 3. Run the test

Node ≥ 22, no dependencies to install for the script itself:

```bash
IDOR_TARGET_ENV=staging \
IDOR_STAGING_BACKEND_URL=http://localhost:3000 \
IDOR_STAGING_SUPABASE_URL=https://<throwaway-project>.supabase.co \
IDOR_STAGING_SUPABASE_ANON_KEY=<staging anon/publishable key> \
IDOR_STAGING_SUPABASE_SERVICE_ROLE_KEY=<optional staging service key> \
node scripts/idor-test/run.js
```

Optional: `IDOR_JOIN_GUESS_ATTEMPTS` (default 32, hard max 40) bounds
the session-code guessing check. 32 is deliberate: the join limiter
allows 30/min/IP, so 32 guesses cross the limit in any window
alignment.

Exit codes: `0` all checks passed · `1` check failures (listed at the
end) · `2` guard refusal (nothing was contacted). Output is a
pass/fail table; tokens, keys, and session codes are never printed.

**Wait 60 seconds between runs.** Rate limiters (60 session
requests/min/user, 30 joins/min/IP) are part of what is being tested;
a fast re-run can trip them and produce misleading 429 failures. The
script hints at this when it happens.

## Coverage

- **Backend API, outsider vs active + waiting sessions:** `GET
  /api/sessions/:id`, `heartbeat`, `decision` (end_now), `PATCH end`,
  `time`, `GET/POST music-state`, `destination`, `route-proposal`
  (+ plural alias), `route-proposal/:id/decision`,
  `route-proposals/active`, join with the real code (full/ended),
  join with a wrong code, join own session, malformed/random IDs —
  plus state-unchanged verification after the attacks.
- **Unauthenticated:** every session endpoint, `create`, `join`, and
  `GET /api/music/trending|search|play/:id` with no token (401), and
  garbage-token spot checks. Authenticated music browsing is allowed
  by design for any user, so only its validation paths are exercised
  (no upstream quota spent). RevenueCat webhook with no/wrong/user-JWT
  secret. Public `/join/<code>` page leaks no session ID/destination.
- **Partner boundaries:** proposer cannot decide their own proposal;
  partner positive controls (accept proposal, music-state request,
  set destination, end drive).
- **Direct Supabase (PostgREST) as outsider / partner / anon-key:**
  select/insert/update/delete on `sessions`, `session_locations`,
  `session_music_state`, `session_music_events`,
  `session_route_proposals`, `session_participants` (outsider read,
  outsider/member inserting others or themselves, roster edit/delete),
  `users`, `pro_entitlements` (including
  self-granting Pro), with victim rows and the roster verified unchanged.
- **Join capacity/rejoin:** joining a full (2/2) session with the real
  code is `409 SESSION_FULL` with no session id/destination leaked; a
  member rejoining by code is idempotent (`rejoined: true`, roster
  unchanged); the host cannot join their own session by code;
  `maxParticipants` outside 2..5 is rejected at create. GET/heartbeat
  roster + legacy `partner*` fields are positive-controlled, as is the
  music snapshot authority being the selector, not the creator.
- **Phase 2 group session (A host, B+C members, D outsider):** creating
  or joining a >2 drive without the `group_sessions_v1` capability is
  `426 UPDATE_REQUIRED` with nothing leaked; member join-lock / code
  rotate / end-for-all / decision `end_now` are `403 NOT_HOST`; host
  lock refuses new joins (`403 JOINS_LOCKED`) while member rejoin still
  works; rotation kills the old code and keeps the lock state; member
  leave deletes their participant + location rows and ends their
  access; host leave transfers host to the longest-present member
  (role/colour 0/mirror); last member leaving ends the session.
- **Phase 3A group music + Pro:** member 3 posts music-state as
  selector/lease holder and the group reads that authority back;
  outsider music-state read/write and pro-grant are denied; claiming
  an outsider as playback authority resolves to the participant
  actor; member-3 pro-grant is answered with a group/grace-aware
  source; `session_pro_grace` direct select/insert is denied to
  members and outsiders alike (backend-only, fail-closed RLS);
  ex-member music-state/pro-grant after leaving are denied.
- **RPCs as outsider:** `save_music_state`, `decide_route_proposal`,
  `update_session_destination`, `join_session_by_code` (also denied to
  a legitimate member directly — service_role only), `leave_session`,
  `end_session_for_all`, `set_joins_locked`, `rotate_session_code`,
  `apply_pro_entitlement`,
  `cleanup_expired_sessions`, `cleanup_old_locations`,
  `cleanup_expired_route_proposals`, and `is_live_session_member`
  probing another user.
- **Realtime:** outsider private-channel join (explicit refusal
  required — silence is a failure), forged websocket + REST broadcasts
  (`location_update`, `session_decision`), public-channel broadcast
  into the private topic, `postgres_changes` subscription — none may
  reach/be received by the wrong user; partner broadcast and
  participant `postgres_changes` are positive controls.
- **Post-end:** ex-participant API, direct-table, and realtime-rejoin
  access after the drive ends.
- **Code guessing:** bounded deterministic wrong codes; none may join,
  the 429 limiter must engage, and every non-limited answer must be a
  plain 404 (no oracle).

Known quirk the test documents rather than hides: an outsider's
route-proposal decision returns HTTP 400, not 403 — the
`decide_route_proposal` RPC's `UNAUTHORIZED` code falls into the
route's default branch. It is still denied and state does not move;
tightening the status mapping is a separate change.

## Safety properties

- Guard runs before any network call; production hostnames, their
  subdomains and preview deployments, the production project names on
  any domain, and the production Supabase ref are refused, as are
  unset env, `IDOR_TARGET_ENV` ≠ `staging`, credential-embedded or
  pathed URLs, and identical backend/Supabase URLs.
- Secrets come from env only, are redacted from output, and are never
  written to disk. Session codes are never printed.
- Deterministic steps and payloads; the only randomness is server-side
  IDs/codes. Test data is ended and, with the service key, deleted;
  without it, anonymous users remain in the throwaway project (delete
  the project when done — that is the cleanest cleanup of all).
- Nothing billable: local backend, free-tier throwaway Supabase, no
  music upstream calls, bounded request counts.

## Offline guard tests

```bash
node --test tests/idor_guard.test.js
```

Covers production refusal (exact/subdomain/preview/custom-domain/
Supabase ref), unset env, target-env assertion, URL shape rules,
bounded deterministic guess codes, redaction, and that `run.js`
guards before any network call. Runs as part of the repo suite:
`node --test "tests/*.test.js"`.
