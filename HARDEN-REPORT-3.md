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

## Phase 2 — destination, routes, navigation, map

Tests: before 695/695 → after 747/747 with the local database (new: 52) · tsc FE/BE clean

Confirmed breaks fixed:
- T-101 (S4): a destination from another phone was accepted unchecked. It is now validated, ordered by the server's version, held to the 8 s cooldown when it has none, and limited to 5 changes per 10 s per phone.
- T-103 (S6): a refused or failed destination change was still shown and announced to the others. It is now saved first and announced after; anything not saved is undone, including open suggestions and their tally.
- T-104: setting the same destination again created a new version, which closed open route suggestions.
- T-106: a slow server reply could put an older destination back.
- T-112 (S5): suggestions were tied to the destination's name only, so two places called "Home" were mixed up.
- T-113 (S23): a suggestion could be accepted long after its 2 minutes; the banner now closes itself and late votes do not count.
- T-117 (found here): a destination name of 101–200 characters could be set but never suggested a route for.
- T-120: on a loop or an out-and-back road the remaining distance could jump to 0 at the start.
- T-123: "Arrived" could fire far beside the route or across a river, or on a coarse fix. "Rerouting" is spoken once per detour, not every 10 s.
- T-098 (found here): accepting a "start navigation" prompt while viewing someone's route used the prompt up and did nothing. It now waits until that view is closed.
- T-110 (found here): when the driver you were meeting left, the route silently switched to another driver. The journey now ends with a notice. Going offline also ends guidance properly.
- T-119 (found here): a double tap on Stop told the others twice.
- T-121 (S22): place results from one city were reused in another; fallback requests started together were sent together; failed searches wrote the query and area to the log.
- T-092 (S21): the map credit was hidden in fullscreen guidance, and a failed map load never recovered.

Suspects disproven (tests kept):
- T-100, T-108, T-109, T-111: destination change during meet/their route, fetch thresholds, retry and "met" behave correctly.
- T-102, T-114: destination rights, cooldown, concurrent changes, and vote rules hold on the real route and database.
- T-128: a partner's position is always rounded to 3 decimals for both routing providers.

Needs a phone: T-098, T-105, T-110, T-118, T-119, T-122, T-092 (see the device script).

Migrations written: none.

Risks / behaviour changes:
- Changing the destination with no connection is now undone with a message. A driver starting a new drive alone keeps it.
- **Migration order.** `20261227_group_semantics_phase3.sql` must run after both `session_participants` files, but its name sorts before them. In filename order, or if Phase 1 is re-run later, the database goes back to "the first answer to a route suggestion decides for everyone". Read-only check for the live database; it should return `true`:
  `select pg_get_functiondef(oid) ilike '%session_route_proposal_votes%' from pg_proc where proname = 'decide_route_proposal';`
  If it returns `false`, run `20261227_group_semantics_phase3.sql` again.

## Phase 3 — sync, notifications, resume

Tests: before 747/747 → after 770/770 with the local database (new: 23) · tsc FE/BE clean

Confirmed breaks fixed:
- T-066 (S9): a queued destination, navigation or end message was lost if its resend hit a dead socket (reproduced on the old code). Resends now have a time limit and go back in the queue; repeats are dropped by the receiver.
- T-066 (found here): a timed-out "navigation started" could be delivered after "stopped".
- T-079: a message that timed out after the drive ended was queued for the next drive (reproduced).
- T-063 (S29): a heartbeat frozen in the background is replaced on return instead of waited for.
- T-064 (found here): a late answer for an old drive could close the new one. Same for all five ways a drive can end.
- T-065: a reply that is not a heartbeat (hotel wifi login page) counted as healthy.
- T-083/T-084: a saved drive that cannot be restored stops sharing before it is forgotten, without touching a drive started meanwhile. A double tap on Retry runs once.
- T-086 (S10): a notification tap during a cold start was lost; it is now kept until the drive is restored. The music buttons never open the drive screen.
- T-087 (S11): Settings (sound, vibration, categories) now apply to system notifications. "Drive ended" is always shown. Damaged saved settings fall back to defaults.
- T-076/T-085: the drive notification could come back after the drive ended.
- T-077: notification setup that failed once was never retried.
- T-078: "went quiet" could stay up after the driver was back.
- T-080: the battery prompt could open after the drive had ended, or never again after a wrong clock.

Suspects disproven (tests kept):
- T-067: queue limits, expiry and "latest wins" are correct.
- T-078: the drive-start sweep does not remove the new drive's notices.
- T-082: end/leave markers never touch another drive and expire correctly.

Not separately tested: T-060–T-062, T-069–T-075, T-081, T-089. These depend on the whole app context or the operating system; existing tests cover parts of them.

Needs a phone: T-069, T-076, T-084, T-085, T-086, T-088, T-090 (see the device script).

Migrations written: none.

Risks / behaviour changes:
- Android fixes a channel's sound when it is created, so turning sound or vibration off adds channels such as "Drive Alerts (no sound)" in the phone's settings.

## Phase 4 — music

Tests: before 770/770 → after 802/802 with the local database (new: 32) · tsc FE/BE clean

Confirmed breaks fixed:
- T-141 (S12): a pause during a slow start, seek or retry was undone on Audius, YouTube and Spotify. Every start now checks whether a newer command came in. All cars also re-check just before a shared start or resume.
- T-141 (found here): unloading YouTube took seconds and then wiped a song picked meanwhile.
- T-146/T-150 (found here): with two quick picks, the slower one could take over from the newer one.
- T-152 (S13): the first search hit was played even when it was a cover, live version, remix, sped-up copy or different song. Hits must now match title, version, artist and length.
- T-170 (found here): the background copy fell back to the first Audius hit when nothing matched.
- T-154 (S14): fallback rows on the Spotify tab were labelled "spotify", so Audius songs asked for Pro and other cars got a wrong identity. The old MusicSearch screen, which played before inviting, is no longer registered.
- T-161 (S30): on a weak link the lease was taken from a phone that was still working. The cadence is now sent with each tick, and a missed claim is repeated.
- T-166 (found here): after a reconnect the app could show "playing" with nothing loaded.
- T-168 (S15): in a group, a car whose first partner was away could move to the next song by itself.
- T-144 (found here): reading the Spotify profile could store a replaced refresh token (signed out later), or undo a disconnect. No signal no longer discards a token that still works.
- T-147: the end of a Spotify song was never noticed; music the driver started in Spotify was treated as ours.
- T-173 (found here): one driver over the daily search limit failed another driver who searched the same words.

Suspects disproven (tests kept):
- T-172: no spelling of the source parameter passes the Pro check.
- T-143: an unrequested YouTube start is stopped; invalid ids never reach the player.
- T-174: invalid track ids are refused before any request.

Already covered by existing tests: T-145, T-149, T-156, T-157, T-159, T-160, T-162, T-163, and parts of T-142, T-158, T-164, T-165, T-173.

Not separately tested: T-148, T-151, T-153, T-167, T-169, T-171, T-175.

Needs a phone: T-143 (adverts, killed player), T-145, T-148, T-155, T-156, T-160, T-161, T-164, T-166, T-170, T-171.

Migrations written: none.

Risks / behaviour changes:
- There is still no shared queue: in a group, a song ends for everyone and someone picks the next. A shared queue would be a new feature.
- Some Spotify picks will now say "not available" where a wrong recording used to play.
- YouTube search results carry no length, so a cover with the same title and no version word can still be chosen when nothing better is found.
- MusicSearchScreen.tsx and MusicCard.tsx are now unused. I did not delete them.

## Phase 5 — money

Tests: before 802/802 → after 851/851 with the local database, counted together with Phases 6 and 7 (new: 49) · tsc FE/BE clean

**Critical (reported before fixing, approved 2026-12-28): a free test payment could become paid Pro that survives launch.**
Test or live was read from the payment's notes, which the payer's browser can set. Reproduced through the real webhook and database functions. The environment now comes only from the order row our server writes; an unmarked order never counts as live. An older test had required the unsafe behaviour and was corrected.

Confirmed breaks fixed:
- T-185/T-186 (S16): all purchases shared one row. A late test payment hid paid days, a test refund removed paid days, a Play event erased Razorpay days, and refunding an old used-up pass shortened a newer one. Each payment now keeps its own unused days.
- T-185 (found here): any refund arriving before its payment cancelled the whole purchase, even a small partial one.
- T-192 (found here): a Play event was dropped when a newer Razorpay event existed. A transfer failing half way lost the purchase. Transfers without an entitlement list were ignored.
- T-180: an order made with test keys opened a live checkout, and the reverse; now refused with "Nothing was charged".
- T-176 (found here): a plan name such as `constructor` passed the plan check. No price existed, so nothing could be bought.
- T-188 (S18): someone no longer on the roster was still counted as a member.
- T-188 (found here): a refunded payer still covered the group for up to 48 h; a new payer could not replace the saved one; every check wrote to the database.
- T-189 (found here): ten old drives could hide the live one, so a covered driver saw the paywall.
- T-190 (S17): without signal a Razorpay buyer lost Pro. Play saying "free" also wiped it.
- T-190 (found here): with Play keys, a refunded buyer kept Pro from the saved copy; someone already Pro who cancelled a top-up was told "Pro unlocked".
- T-193 (found here): a saved Pro without an account was accepted for any account.

Suspects disproven (tests kept): T-177, T-178, T-179, T-181, T-182, T-183, T-184, T-187, T-191, T-194, T-195.

Migration written, NOT applied: `20261228_razorpay_rails.sql`. Rollback in its header. It contains the Critical fix and S16 together. The first run marks all existing orders and Razorpay grants as test, which is right only while no live key has been used.

Risks / behaviour changes:
- The new backend cannot start a checkout or process payments until this migration is applied. It answers with an error and Razorpay retries; no money is taken.
- Refunds take back only that payment's unused days.

## Phase 6 — vibes, UI, accessibility

Confirmed breaks fixed:
- T-124 (S20): in a group the quick vibe bar now says "To everyone", also to TalkBack. Pairs see no change.
- T-125 (S20): a quick vibe that could not be sent now says so.
- T-138 (found by reading): TalkBack could reach the hidden Music tab from Drive. Pinned in source only; needs a phone.

Disproven earlier: T-128.

Known and unchanged: a second vibe within 2 seconds is dropped without a message, even to another driver (T-125).

Not separately tested in this pass: T-126, T-127, T-129 to T-137, T-139, T-140. Existing tests cover parts of them; the visible parts are in the device script.

## Phase 7 — release gates

Confirmed breaks fixed:
- T-196 (S19): version numbers are now compared by a test and by the release gate. Bumped to 1.0.39 (62).
- T-197 (S19): a local `assembleRelease` accepted the free-Pro test switch. It now stops; checked with a Gradle dry run. A private test APK needs `-PallowTestUnlock=true`. EAS production refuses example Play keys.
- T-204: with a server that has no group drives, the app showed the size the host picked; it now shows a pair and says so.
- T-201, T-209: a missing setting and outdated release notes documented.

Already correct: T-198 (no debug signing fallback), T-199 (file checked in the code and live), T-206 (covered by the Phase 1 and 3 tests), T-204 old app joining a pair or group.

Not separately tested: T-202, T-203, T-207, T-208. T-205 is in the device script.

## Phase 8 — device script

`docs/device-test-script.md`. Nothing in it has been run.

## Apply order

1. Check that these are applied, in this order: `20261227_session_participants.sql`, `20261227_session_participants_phase2.sql`, `20261227_group_semantics_phase3.sql`, `20261227_session_pro_grace_phase3.sql`. File-name order is wrong for them.
2. `20261228_heal_roster_lock.sql`
3. `20261222_razorpay_payments.sql` and `20261223_razorpay_env_isolation.sql` if missing, then `20261228_razorpay_rails.sql`. Never run the first two again afterwards.
4. Deploy the backend.
5. Build the app.

## Decisions (Abhay, 2026-12-28)

- APK: 32-bit and 64-bit ARM; x86 left out of release packages.
- Destination: anyone in the group may change it, with name shown, cooldown and confirm-clear. No code change.
- Shared queue: after the release (`docs/roadmap.md`).
- `MusicSearchScreen.tsx` and `MusicCard.tsx` deleted.

## Still open

- S28: closed by PR #70, only the host can extend a group drive or schedule its end. (An earlier version of this report wrongly described S28 as being about the destination.)
