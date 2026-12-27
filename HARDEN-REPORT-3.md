# Hardening pass 3 — phase reports

Branch `test/full-hardening-pass` off `main` (`0a1980ef`).

The first commit (`43964a42`) is not part of this pass: it holds eight
files that were already changed but uncommitted in the working tree when
the pass began. They were committed unchanged.

Database tests need a local throwaway Postgres (`PD_TEST_PG_PORT`, see
`tests/helpers/pg.js`) and are skipped without one.

## Phase 1 — identity, membership, location privacy

Tests: before 637/637 → after 695/695 with the local database (new: 58) · tsc FE/BE clean

Confirmed breaks fixed:
- T-041 (S1): drivers 3–5 stopped sharing in the background; the check only knew the creator and first joiner.
- T-002 (S2): a 429 or 500 while refreshing the login token deleted the stored user and created a new one (reproduced on the old code). A keystore read error or slow start did the same.
- T-003: app start, warm-up and first requests could each create a user; now one shared attempt.
- T-004: a session save killed midway could leave an unreadable mix; writes now switch over in one step.
- T-024 (S3): a heartbeat racing "Leave" put the leaver back on the roster (reproduced on Postgres).
- T-052 (S7): a phone clock running ahead kept a silent driver "live" and blocked later fixes.
- T-079 (S8): a position could be written after the drive ended (retry timer, check still in flight).
- T-047: a late "drive is over" answer for an old drive stopped sharing in the new one.
- T-051: delayed fixes were stamped "now"; they keep their real time. Invalid coordinates are not sent.
- T-036 (S24): someone outside the drive could use up the group's request budget and block Leave/End.
- T-021 (S25): lazy expiry could end a drive that had just been extended or joined.
- T-012 (S26): a code still held by an ended drive gave a 500; now retried with a new code.
- T-028 (S27): leaving/ending an already-ended drive returned the old roster.
- T-027 (found here): a database fault was answered 403/404, which the app reads as "drive gone" and forgets it; now 503.
- T-083 (partly, found here): an offline relaunch erased the saved drive; it is kept so Retry works. Code change only, no behavioural test yet.

Suspects disproven:
- S25, `/time` and `/pro-grant` on ended drives: `/time` returns only the clock; `/pro-grant` already refuses.
- T-017, T-018, T-023, T-031–T-033, T-037, T-038: joins, leaves, rotation, end rights, RLS and grants hold under real concurrency; kept as regression tests.

Migrations written (not applied):
- `20261228_heal_roster_lock.sql` — takes the session lock while healing the roster (T-024). Function change only, no data change. Rollback: re-run the old definition (in the file header). The backend works with or without it.

Risks / behaviour changes:
- Leave, End, lock and rotate have their own limit of 30/min per member instead of sharing the group's 120.
- Session routes can now answer 503 where they used to answer 403/404/500.
- The stored login uses a new layout. Existing installs are read and moved over; downgrading to an older app version would not find it and would start a new user.

Decisions for Abhay:
- S28: any member can extend or schedule the end of a group drive. The code says this is intended, so it is unchanged.
- T-014: the limit of 3 waiting drives per host is a soft cap (two creates at once can pass it). Unchanged.

