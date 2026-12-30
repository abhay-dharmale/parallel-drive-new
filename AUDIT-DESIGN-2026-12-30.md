# Parallel Drive: design and full test run, 2026-12-30

Branch `test/design-audit-2026-12-30`, version 1.0.40 (build 63). Not merged. Nothing in production was changed and no money was spent.

## 1. Summary

- The most serious find: **a new user who tapped an invite link could join a drive without seeing the privacy sheet.** Fixed.
- On a small phone with large text, a drive could not be started at all. Fixed.
- No critical security hole was found.
- Still blocking real payments: the Terms page answers "404 not found".
- **Nothing here was tested on a real phone.** Screens were checked on an emulator with a pretend backend and pretend drivers.

## 2. What was tested, and how

| Check | Before | After |
|---|---|---|
| Automated tests, database tests included | 928 run, 928 pass | 962 run, 962 pass, 0 skipped |
| Type checks, app and backend | clean | clean |
| Release gate script | not run on the starting code | passes |

Screens were viewed at normal size, and the main ones also at 360×640 with 1.3× text, in light and dark. The app is portrait only, so landscape does not apply.

**Not viewed on screen:** notification settings, "their route" banner, route suggestions, music while playing, the partner card on small phones, sheets on small phones. Four fixes are covered by tests or code only, not looked at again after the change: the gap after the keyboard closes, distance on its own line in search results, larger paywall link targets, and the app name on the dark loading screen.

### The ten areas

"Pass" means the automated tests for that area pass. It does not mean it was tried in a car.

| Area | Result | Still needs a phone |
|---|---|---|
| 1 Join and host | Pass. Also ran both new database files on a real local database | 6-hour drive with an extension |
| 2 Location | Pass | Screen off for hours, phone makers' battery killers, weak GPS |
| 3 Map and navigation | Pass. Meet and turn-by-turn seen on the emulator | Arrow while turning, 300 m down to 10 m |
| 4 Music | Pass | Real sound, drift, Spotify, YouTube adverts |
| 5 Pro and payment | Pass. Terms page 404 confirmed | Test-key checkout, refund |
| 6 Vibes and notes | Pass after 5 fixes. Both seen on Drive and Music | Alerts with the app closed |
| 7 Sync and resume | Pass. Offline and recovery seen on the emulator | Airplane mode, dead spots |
| 8 Security | Pass. Live server refuses a request without login (401); security headers present, but the website has no content policy header | `friend_score_stories` and `password_reset_tokens` are not in this project: run the query in section 6 |
| 9 Release | Settings correct: 1.0.40 (63), ARM only, signing key matches the website file | **No 1.0.40 APK was built.** The APK in your build folder is an older one that still contains x86. Do not publish it |
| 10 Speed | See below | Cold start, battery |

### Speed and data

| What, per phone per hour | Now |
|---|---|
| Heartbeat requests | 180. Whole drive: 360 for two, 900 for five |
| Clock checks | 40 with music, 15 without |
| Position saves to the database | 240 moving, 120 parked |
| Live position messages | 225 parked, 900 driving, **3,600 navigating on a highway** |

The last number is higher than your own rule intends. See decision 2. These come from calculation, not from a phone.

## 3. Design table

### Fixed

| Screen | Problem | Severity |
|---|---|---|
| Join (invite link) | Privacy sheet skipped for a new user | High |
| Where to? | Small phone with large text: Start driving off screen | High |
| Where to? | Small phone: search results hidden behind the keyboard | High |
| Drive | A long name pushed the End button off screen | High |
| Vibe sheet | Group: the note being typed was hidden behind the keyboard | High |
| Vibe sheet | After a private note failed, the sheet came back set to Everyone, so sending again showed it to the whole group | High |
| Vibe bubble | Notes cut to "Stop at the ne…". Now up to 3 lines, shown for 7 seconds | High |
| Drive | A vibe was credited to the wrong driver for 20 seconds | Medium |
| Drive | Your own phone being offline looked like the host was silent | Medium |
| Home | Small phone: text and button overlapped | Medium |
| Drive | Small phone: the map left almost no room for the cards. It is still 416 on normal phones | Medium |
| Map | Recenter could leave a driver under the map buttons | Medium |
| Where to? | Nothing shown when no place is found; place names cut off | Medium |
| Several | Grey, status and End button text too faint | Medium |
| Loading | App name almost invisible in dark mode | Medium |
| Vibe sheet, bubble | One driver had two colours | Low |
| Home, paywall, Drive, vibe sheet | Small touch areas now 44dp | Low |
| Drive | TalkBack did not say how far or how recent a driver is | Low |
| Website | Links went to one version; now the releases list. Claims the app does not keep were corrected; phone layout fixed | Medium |

### Not changed

| Screen | Problem | Severity | Needs |
|---|---|---|---|
| Drive | App switches to dark by itself when a partner connects, and saves it | Medium | Decision 1 |
| Privacy sheet | "Encrypted & private" says more than is true: the group sees your location | Medium | Decision 3 |
| Dark map | Roads nearly invisible | Medium | Mockup 3 |
| Dark mode | White on the blue button is 3.99:1; the minimum is 4.5:1 | Medium | Mockup 2 |
| Where to? | Names do not line up; dots differ from map colours | Low | Mockup 1 |
| Start screen | Shows the old blue "A" logo, and flashes white in dark mode | Low | New logo file from you |
| Buttons | Blue and sage are both used as the main button | Low | Decision 5 |
| Name screen | "Create drive" does not create yet; "Continue" is more honest | Low | Your word |
| Meet | The same trip showed 2 min once and 5 min another time | Low | Check on a phone |

Mockups: open `docs/mockups/design-audit-2026-12-30.html` in a browser. None of it is in the app.

## 4. Proof for the main fixes

| Fix | Proof |
|---|---|
| Privacy sheet | Fresh install, tapped an invite: went straight to "Join drive". After: the sheet comes first, the code is kept, and it is asked once |
| Note behind keyboard | Seen with 5 drivers, then seen fixed |
| Cut-off note | Seen, then a 65-letter note from a 29-letter name shown in full on Drive and Music |
| End button, Home, Where to? | Old and new builds compared at 360×640 with large text |

New tests were run against the old code first for the later fixes, and failed there as they should. Two older checks were updated on purpose: "map is 416 high" now allows short phones, and "the vibe sheet never scrolls" now allows the group list to scroll, because that rule was written for two drivers.

## 5. Decisions for you

| # | Question | My recommendation |
|---|---|---|
| 1 | Should the app keep switching itself to dark? | No. Keep what the person chose |
| 2 | Limit live position messages while far apart? | Yes. Up to 75% fewer. A five-car drive on a highway sends about 90,000 counted messages an hour |
| 3 | Change the "Encrypted & private" label? | Yes, to "Shared only with your group" |
| 4 | Terms page | Write it before live payments. Rule: no refunds except payment failure |
| 5 | Blue or sage for main buttons? | Blue for the one main action, sage for the rest |
| 6 | Mockups 1, 2 and 3 | Yes to all three; 3 helps most at night |

## 6. Database changes: exact order

Run in the Supabase SQL editor. File-name order is wrong. I did not check which ones production already has. Older files, up to `20261222_pro_entitlement_hardening.sql`, come first.

| Step | File in `supabase/migrations/` |
|---|---|
| 1 | `20261227_session_participants.sql` |
| 2 | `20261227_session_participants_phase2.sql` |
| 3 | `20261227_group_semantics_phase3.sql` |
| 4 | `20261227_session_pro_grace_phase3.sql` |
| 5 | Run check A |
| 6 | `20261222_razorpay_payments.sql`, then `20261223_razorpay_env_isolation.sql`, **only if never applied** |
| 7 | `20261228_heal_roster_lock.sql` |
| 8 | `20261228_razorpay_rails.sql` |
| 9 | `20261230_cleanup_count_from_activation.sql` |
| 10 | `20261230_host_handover_prefer_online.sql` |
| 11 | Deploy the backend, then build the app |

**Never run the step 6 files again after step 8.** They silently bring back the old payment function.

Check A must say `true`. If not, run step 3 again:

```sql
select pg_get_functiondef(p.oid) ilike '%session_route_proposal_votes%' as ok
from pg_proc p where p.proname = 'decide_route_proposal';
```

Check B lists tables without row protection. It must return no rows:

```sql
select relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity;
```

## 7. Phone tests owed

None have been run. The full list with steps is in `docs/device-test-script.md`. New ones are in its section 9. Do these first:

| Test | Do | Pass | Fail |
|---|---|---|---|
| P-01 invite | Fresh install, tap an invite link | Privacy sheet, then Join with the code filled in | Join with no sheet |
| P-02 note | 5 drivers, type a note | You can see what you type | Keyboard covers it |
| L-01 extend | Drive for 5 h 50 min, host opens the app | Asked to extend, goes past 6 h | Drive ends |
| N-01 to N-08 arrow | Walk from 300 m to 10 m | Arrow keeps pointing at the person | Lags or points wrong |
| T-084 screen off | Lock one phone for 60 min | Position age under 60 s | Gap over 2 min |
| T-190 payment | Test keys: success, fail, cancel | Pro only after success | Pro after fail |
| T-200 ARM only | `unzip -l app-release.apk \| grep lib/x86` | Prints nothing | Prints files |

## Update: decisions applied (Abhay said yes to all five)

1. Partner connecting no longer switches the app to dark.
2. Far apart (>2 km) live position sends drop from ~3,600/hr to ~450/hr at highway speed; close/meet freshness unchanged.
3. Privacy label now reads "Shared only with your group".
4. Blue is the one main action (deeper blue in dark mode, passes contrast); sage wash for the rest.
5. All three mockups applied: driver rows line up with map colours, deeper dark button, navy dark map with lighter roads (stock dark style is the fallback if the recolour cannot load).

Terms page (decision 4 in the table above) is still open and still blocks live payments.
