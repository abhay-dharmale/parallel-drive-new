# Delta audit before build 1.0.40, 2026-12-31

Branch `test/delta-audit-2026-12-31`, from main `dfb10bc7`. Only the changes since PR #77 and the release blockers were checked.

## 1. Verdict: BUILD, after merging this branch

- Do not build from `dfb10bc7`. It has the four app faults in section 2.
- Run the database changes (section 6) and deploy the backend before anyone installs the APK.
- Do the phone tests (section 8) before you publish. **Nothing here was tested on a real phone.**
- Keep payments in test mode. The Terms page is still missing (404).

## 2. Fixed on this branch

Each has a test that failed before the fix, in `tests/delta_audit_20261231.test.js`.

| # | Problem | Now |
|---|---|---|
| 1 | More than 2 km apart with the screen off, a moving driver's position came every 20 s. The app calls a driver "live" for 15 s, so they would flicker to "last seen" | At most 10 s apart |
| 2 | Navy map: road names kept a dark grey made for another background | Same light colour as other labels |
| 3 | Navy map: if its download failed once, the app stayed on the near-black map until restart | Tries again every 30 s |
| 4 | Dark mode: white text on pale blue was hard to read (4.0:1) on 13 screens and panels, including the Pro buy button | Deeper blue, 5.0:1 |
| 5 | Website said positions are rounded before routing. Your own start point is sent exactly, as the privacy page says | Website now says so. Goes live when merged and deployed |

Fix 1 also changed an older test that expected the 15 s and 12 s timers.

## 3. The five decisions from PR #77

| Decision | Result |
|---|---|
| No automatic dark | Works. Partner joined in light mode, app stayed light (emulator) |
| Fewer sends when far apart | Works with the app open. Close and meeting are unchanged. Needed fix 1 |
| "Shared only with your group" | Shown. See question 1 |
| Blue main, sage rest | Works after fix 4. Contrast: sage 11.4 light, 12.1 dark; blue 6.5 light, 5.0 dark |
| Driver rows, dark button, navy map | Works after fixes 2 and 3 |

## 4. Other checks

| Check | Result |
|---|---|
| Tests | 974 run, 974 passed, 0 skipped, database tests included |
| Type checks, release gate | Clean |
| Version | 1.0.40 (63) in app config, Gradle and package file; About shows 1.0.40 |
| Driver count selector, map follows theme | Seen, correct |
| Invite link on a fresh install | Privacy sheet first, then Join with the code filled in |
| Small screen, large text | Start a drive visible; End visible with a long name |
| Custom note | Stays above the keyboard with 5 drivers. Full-length note and private retry: tests only |
| Offline start in dark | Blank cream map while offline, navy map by itself after signal returned |
| Website | Live. All 4 download links go to the releases list; privacy link works |
| Join, host, extend, background, group music, payments, notifications, resume | Existing tests pass. Not tried by hand |

Not proved on screen: road names. The emulator draws no map text in either theme, so check this on a phone (D-02).

## 5. Speed and battery

Positions sent per hour, calculated by running the real timing code, not measured on a phone:

| Situation | Before PR #77 | Now |
|---|---|---|
| Over 2 km apart, navigating, 90 km/h | 3,600 | 450 |
| Over 2 km apart, app open, not navigating, 90 km/h | 900 | 450 |
| Over 2 km apart, screen off | 360 | 360 |
| Under 2 km, navigating | 3,600 | 3,600 |
| Someone is meeting you | 3,600 | 3,600 |

- The saving is only while the app is open. With the screen off there is none.
- A parked phone with the screen off sends every 20 s, so it can show "last seen" briefly. This is older than PR #77 and I left it alone.
- Cold start, re-renders and battery were not measured. They need a release build on a phone.

## 6. Release blockers

| Item | State |
|---|---|
| Terms page | 404. Blocks live payments only |
| Old APK in the build folder | 1.0.39 with x86 files. **Do not publish** |
| Signing key | The old APK's key matches the first key in the live link file |
| Test unlock | Release gate passes. Never add `-PallowTestUnlock` |
| Database changes | Not applied by me. I did not check what production already has |

Database order, in the Supabase SQL editor. File-name order is wrong. Files up to `20261222_pro_entitlement_hardening.sql` come first.

1. `20261227_session_participants.sql`
2. `20261227_session_participants_phase2.sql`
3. `20261227_group_semantics_phase3.sql`
4. `20261227_session_pro_grace_phase3.sql`
5. Run the check below. It must say `true`; if not, run step 3 again
6. `20261222_razorpay_payments.sql`, then `20261223_razorpay_env_isolation.sql`, **only if never applied**
7. `20261228_heal_roster_lock.sql`
8. `20261228_razorpay_rails.sql`. Never run step 6 again after this
9. `20261230_cleanup_count_from_activation.sql`
10. `20261230_host_handover_prefer_online.sql`
11. Deploy the backend

```sql
select pg_get_functiondef(p.oid) ilike '%session_route_proposal_votes%' as ok
from pg_proc p where p.proname = 'decide_route_proposal';
```

## 7. Build and check the APK

I did not run this build. In Git Bash, from the project folder, on merged main:

```bash
cd frontend/android
./gradlew clean assembleRelease -PreactNativeArchitectures=armeabi-v7a,arm64-v8a
cd app/build/outputs/apk/release
cp app-release.apk parallel-drive-v1.0.40.apk
```

`clean` also deletes the old 1.0.39 APK in that folder. Copy it elsewhere first if you want to keep it.

| Check | Command | Must be |
|---|---|---|
| ARM only | `unzip -l parallel-drive-v1.0.40.apk \| grep lib/x86` | Prints nothing |
| Size | `ls -l parallel-drive-v1.0.40.apk` | Not above the old 99,873,221 bytes |
| SHA-256 | `sha256sum parallel-drive-v1.0.40.apk` | Copy into the release notes |
| Version | `<build-tools>/aapt2 dump badging parallel-drive-v1.0.40.apk` | 1.0.40, code 63 |
| Signing key | `<build-tools>/apksigner.bat verify --print-certs parallel-drive-v1.0.40.apk` | SHA-256 below |

`64137af828f13f55c230921d8c90a0b6e9623e07f2a4abf2b542d00c57f0f628`

`<build-tools>` is the newest folder in `%LOCALAPPDATA%\Android\Sdk\build-tools`.

## 8. Phone tests

| Test | Do | Pass | Fail |
|---|---|---|---|
| D-01 far, screen off | Two phones over 2 km apart, both moving, lock one for 10 min | Stays live | Flickers to "last seen" |
| D-02 navy map | Dark mode, zoom into a town | Road names readable | Dark or missing names |
| D-03 no signal | Dark mode, start a drive in airplane mode, then turn it off | Navy map within about 30 s | Stays blank or near-black |
| D-04 theme | Light mode, partner joins | Stays light | Turns dark |
| P-01 invite | Fresh install, tap an invite link | Privacy sheet, then Join with the code | No sheet |
| P-02 note | 5 drivers, type a note | You can see what you type | Keyboard covers it |
| Update | Install over the current app | Installs, settings kept | "App not installed" |
| L-01 extend | Drive for 5 h 50 min, host opens the app | Asked to extend, goes past 6 h | Drive ends |
| T-084 screen off | Lock one phone for 60 min | Position age under 60 s | Gap over 2 min |
| Music | Group of 3, play a song, lock the phones | In step on all phones | Drifts or stops |
| T-190 payment | Test keys: success, fail, cancel | Pro only after success | Pro after fail |

Full list: `docs/device-test-script.md`.

## 9. Questions for you

1. **Change the label "Shared only with your group"?** The same sheet says your start point goes to public routing servers, so "only" is not fully true. I suggest "Your group sees your location".
2. **Is Monthly meant to cost the same as 1 week?** Both are ₹149, in the app and on the website, so nobody has a reason to buy the week.
3. **When will the Terms page be written?** Needed before live payments, not for this build.
