# Parallel Drive: full audit, 2026-12-29

Branch `test/full-audit-2026-12-29`, version 1.0.40 (build 63). Not merged. Nothing in production was changed and no money was spent.

## 1. Summary

- 22 problems were reproduced and fixed.
- No critical security hole was found.
- Before taking real payments: publish a Terms page. The paywall's Terms link gives "404 not found" today.
- Before the next release: apply the database changes in section 6, in that order.
- Nothing here was tested on a real phone. Spotify approval and live payments were not tested either.

## 2. What was tested, and how

| Check | Before | After |
|---|---|---|
| All automated tests | 838 run: 835 pass, 0 fail, 3 skipped | 910 run: 910 pass, 0 fail, 0 skipped |
| Database tests | 30 pass, run separately | 30 pass, included in the 910 |
| Type checks, app and backend | clean | clean |
| Release gate script | not recorded | passes |

- The three database test groups are skipped unless a local test database is running. I ran one on this computer, then stopped it.
- All 12 areas were checked by reading the code, plus automated tests. That covers logic, not how it feels in a car.
- Break-in attempts on the local database: a stranger could read no drive, position, member, payment or Pro row. A drive member could not move, rename or remove someone else, end the drive directly, or give themselves Pro.
- Release settings: Gradle was asked what it would package. No new APK was built.

### Speed, measured in tests

| What | Before | After |
|---|---|---|
| Direction arrow after a turn | stopped 9 to 19 degrees short | within 1.5 degrees; within 10 degrees in 250 ms |
| Position updates when a nearby driver is not the first partner | every 8 s | every 2 s |
| Route requests on the "Where to?" screen, per 1 km driven | one per position update | 3 |
| Extra server reads in a healthy drive | 0 | 0 |

## 3. Problems found and fixed

High = wrong or unsafe for many drives. Medium = wrong in some cases. Low = small or cosmetic.

| # | What happened | Who | Level | Proof (file in `tests/`) |
|---|---|---|---|---|
| 1 | Every drive stopped at 6 hours. The "extend" question existed but never appeared | Long drives | High | `extend_drive_wired` |
| 2 | The invite web page and README said your exact location is never shown to your partner. It is shared with everyone in the drive | Everyone | High | `privacy_claims_and_preview` |
| 3 | The Back button counted as "I agree" on the privacy sheet | New users | High | `privacy_claims_and_preview` |
| 4 | In a group, one driver going silent was hidden while others were still sending | Groups | High | `group_location_freshness` |
| 5 | Arrows were drawn 45 degrees off and ignored a turned map | Meet mode | High | `meet_arrow_truth` |
| 6 | The compass arrow never finished a turn and misread the phone's accuracy level | Meet mode | High | `heading_truth`, `near_nav_gyro` |
| 7 | Tapping an invite link during a drive opened Join on top of it. You could end up in two drives | Anyone with a link | High | `links_vibes_restore` |
| 8 | The 1.0.39 APK still held emulator (x86) files. It is bigger than needed, and on an x86 device it would likely install but not start | Downloads | Medium | `privacy_claims_and_preview` |
| 9 | An old partner position still looked live on the arrow. Very close up, the arrow pointed somewhere even when GPS could not know | Meet mode | Medium | `meet_arrow_truth` |
| 10 | Position updates slowed down based on the first partner only | Groups | Medium | `group_location_freshness` |
| 11 | A drive that ran out of time said your partner or host ended it | Everyone | Medium | `extend_drive_wired` |
| 12 | Resuming music was not timed together if the first partner was offline | Groups | Medium | `music_group_truth` |
| 13 | Moving to another point in a song landed off if a phone's clock was wrong | Shared music | Medium | `music_group_truth` |
| 14 | Music control could pass to a driver who was offline | Groups | Medium | `music_group_truth` |
| 15 | One driver stopping navigation removed another driver's invite | Groups | Medium | `music_group_truth` |
| 16 | A second, different vibe within 2 seconds was dropped but shown as sent | Everyone | Medium | `links_vibes_restore` |
| 17 | Your chosen route jumped back to the fastest one while the car moved | Joining drivers | Medium | `privacy_claims_and_preview` |
| 18 | Closing the Spotify page during a reconnect logged you out | Spotify users | Medium | `music_group_truth` |
| 19 | The paywall's Privacy link gave 404. The page is written and goes live when you deploy the backend | Buyers | Medium | `privacy_claims_and_preview` |
| 20 | Starting or stopping navigation was not announced if the selected driver was offline | Groups | Medium | `meet_arrow_truth` |
| 21 | Songs you picked said "Added by" your partner, and a demo name could appear | Shared music | Low | `music_group_truth` |
| 22 | A cleared search box filled up again. "Restore purchases" text was misleading | Everyone | Low | `privacy_claims_and_preview`, `links_vibes_restore` |

Some proofs check that the right code is in place, not the behaviour on a phone. This applies most to screen and button fixes (2, 3, 7, 12, 13, 15, 18). Section 5 covers those on real phones.

Also corrected without a test: README and release notes said "two drivers" and "payment coming". The in-app privacy text now also names YouTube, Spotify, Apple's iTunes search and Razorpay.

## 4. Decisions for you

| # | Question | My recommendation |
|---|---|---|
| 1 | Terms page: does not exist. It needs your refund rules | Write it before live payments. This is the only one that blocks selling |
| 2 | Ask everyone to accept the privacy text again? It now names more services | Yes. I left the version at v3, so nobody is asked again yet |
| 3 | Host's phone dies: nobody else can extend the drive. Leaving hands over to the longest-present driver, even one who is offline | Prefer an online driver, and let the next driver extend after 10 minutes of host silence |
| 4 | No notification before the 6 hour limit if the app is in the background | Add one 15 minutes before |
| 5 | Pro price by group size (`seat_tier`) is stored but not enforced: any Pro pass covers up to 5 drivers | Keep it until you see real sales. Pricing unchanged |
| 6 | A drive member with a modified app could send live messages under another member's name. Strangers cannot | Accept for now; the fix is to send through the server, which is slower |
| 7 | Database clean-up can end a drive up to 2 hours early, counting 24 hours from creation and not from the start | Fix in a later database change |

Not fixed, low risk: the drive screen redraws often while the arrow turns (watch battery in N-09). If the answer to an "extend 6 hours" tap is lost, tapping again can add 6 more hours, never past 24.

## 5. Phone tests still owed

None of these have been run. Exact steps with pass and fail are in `docs/device-test-script.md`. Use the release APK. Most important first:

1. **L-01 extend.** Leave a drive running for 5 h 50 min, then the host opens the app. Pass: it asks to extend, and the drive continues past 6 hours. Fail: no question, or the drive ends.
2. **N-01 to N-08 arrow.** Two people outdoors, from 300 m down to 10 m. Pass: the arrow keeps pointing at the other person. Fail: it lags, points 45 degrees off, or looks live when old.
3. **T-084 and T-085 screen off.** Lock one phone for 60 minutes. Pass: position age stays under 60 seconds. Fail: a gap over 2 minutes.
4. **L-03 invite link during a drive.** Pass: you stay in your drive. Fail: Join covers it.
5. **M-01 group music.** Three phones, first partner offline; pause, resume, seek. Pass: the others stay in step. Fail: they drift apart.
6. **T-190 payments, test keys only.** Success, failure, cancel, app switch. Pass: Pro appears within 30 seconds only after success.
7. **T-198 update.** Install over 1.0.39. Pass: no uninstall needed, same user. Fail: signature error.
8. **T-200 ARM only.** After building, `unzip -l app-release.apk | grep lib/x86` must print nothing.
9. **N-09 battery.** 30 minutes screen on, 30 off. Pass: clearly lower use with the screen off.

Cannot be tested here at all: Spotify's approval of your app, a live Razorpay payment, and phone makers' battery killers.

## 6. Database changes: exact order

Run in the Supabase SQL editor. File-name order is wrong. I did not check which ones production already has.

| Step | File in `supabase/migrations/` | If it is missing |
|---|---|---|
| 1 | `20261227_session_participants.sql` | Creating and joining drives answers "not ready" (503) |
| 2 | `20261227_session_participants_phase2.sql` | Joining, leaving, lock and new code answer "not ready" (503) |
| 3 | `20261227_group_semantics_phase3.sql` | One driver's vote decides a route for all; no "set by" name |
| 4 | `20261227_session_pro_grace_phase3.sql` | Pro stops for the group as soon as the payer leaves |
| 5 | Run the check below | |
| 6 | `20261228_heal_roster_lock.sql` | Rarely, someone who left can reappear |
| 7 | `20261222_razorpay_payments.sql`, then `20261223_razorpay_env_isolation.sql`, only if never applied | Step 8 fails |
| 8 | `20261228_razorpay_rails.sql`, before any live payment exists | The new backend refuses to start a checkout |
| 9 | Deploy the backend, then build the app | |

Check after step 4. It must say `true`:

```sql
select pg_get_functiondef(p.oid) ilike '%session_route_proposal_votes%' as ok
from pg_proc p where p.proname = 'decide_route_proposal';
```

If it says `false`, run step 3 again. I reproduced this: running step 3 before step 1 gives no error but leaves the old voting rule.

**Never run the two files in step 7 again after step 8.** I reproduced this too: they run without an error and silently bring back the old payment function.

Two tables, `friend_score_stories` and `password_reset_tokens`, are not in this project, so I could not check them. This read-only query lists every table without row protection. It should return no rows:

```sql
select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity;
```

## 7. Release notes for you

- Version 1.0.40 (63), because tag v1.0.39 was made before PR #71.
- The existing 1.0.39 APK is signed with the key the website trusts, so 1.0.40 should install over it if you use the same key.
- Do not publish the 1.0.39 file from the build folder: it has the x86 files.
