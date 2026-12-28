# Device test script — hardening pass 3

None of these have been run. Use the exact release APK, not a dev
build. A = Abhay's phone, B = Shila's phone, C/D/E = extra phones.
Write pass or fail next to each line, with the time if it fails.

## Before you start

- [ ] Backend deployed and migrations applied (see HARDEN-REPORT-3.md, "Apply order").
- [ ] Both phones: location "Allow all the time", battery "Unrestricted".

## 1. One phone

| Case | Do | Pass | Fail |
|---|---|---|---|
| T-210 update | Install over 1.0.38 while a drive is running, open the app | Same drive, same user, Pro unchanged | New user, or drive gone |
| Cold start | Force-stop, open, tap Start once | Drive starts from that one tap | Second tap needed, or two drives |
| T-092 solo nav | Set a destination, navigate, drive 1 km | Puck moves smoothly and turns with the road | Frozen or jumping puck |
| T-136 lists | Scroll Audius, YouTube and Spotify lists to the end, normal and largest font | Last row fully above the vibe bar | Last row hidden |
| T-137 theme | Switch light/dark on Drive, Music, paywall, sheets | All text readable | Unreadable text |
| T-138 TalkBack | TalkBack on, swipe through the Drive tab | Never lands on Music rows | Reads hidden Music rows |
| T-083 end | End the drive, force-stop, reopen | Home at once, drive does not return | Drive returns, or its notification stays |
| T-086 tap | Force-stop during a drive, tap its notification | Opens that drive | Opens Home |

## 2. Two phones

| Case | Do | Pass | Fail |
|---|---|---|---|
| T-199 link | Send B the join link, tap it | App opens on Join with the code | Browser opens |
| T-084 background sender | A locks the phone for 60 min while driving; B watches | A's age on B stays under 60 s | Gap over 2 min |
| T-085 background viewer | B locks for 60 min, then opens | A's true position within 10 s | Old position shown as live |
| T-088 ColorOS | On an Oppo/OnePlus/Realme, swipe the app away during a drive | Sharing continues, or B shows A as offline within 2 min | B shows A live but still |
| T-069 airplane | 10 min drive, A in airplane mode for 2 min | B shows quiet, then offline; back live within 15 s of signal | Stays offline or shows old position as live |
| T-090 sync lost | Keep A offline 90 s | "Sync lost" once, then "recovered" once | Repeated notices |
| T-105 destination in background | B minimised; A changes the destination | One notice; opening it shows the new route | No notice, or old route |
| T-098 meet | Meet, then switch to "theirs", minimise 2 min, return | Same mode and target, distance falls | Mode lost or route to the old point |
| T-118 seam | In Meet, watch where the two route parts join | One continuous line | Gap or double line |
| T-119 weak signal | Meet with 2G only | Puck stays on the road, no big jumps back | Drifts off or loops |
| T-122 arrive | Drive to the destination | "Arrived" once | Never, or repeated |
| T-110 leave | In Meet, B leaves the drive | Journey ends with a message | Route moves to someone else |
| T-125 vibes | Send each quick vibe, B minimised | Right label, one chime | Wrong label, or none |

## 3. Music, two phones side by side

| Case | Do | Pass | Fail |
|---|---|---|---|
| T-155 beat | Same Audius song on both, 5 min | Offset under 300 ms by ear or recording | Clear echo |
| T-141 pause | Pause within 1 s of picking a song, 10 times, on Audius and YouTube | Always stays paused on both | Starts by itself |
| T-143 YouTube | Play a song with an advert; swipe the player away | B waits or resumes at the right place | Phones stay apart over 10 s |
| T-161 weak link | A on 2G for 3 min | Control does not jump between phones | Play/pause flips by itself |
| T-166 reconnect | B in airplane mode 1 min while playing | Same song, right place, within 15 s | Says "playing" but silent |
| T-170 background | YouTube playing, lock both phones | Same recording continues | Another version plays |
| T-162 / T-171 | Bluetooth on one phone, wired on the other; take a phone call | Offset can be corrected; music returns after the call | Stays silent |
| Spotify | Premium + Premium, Premium + Free, song end, pause in the Spotify app | Honest message for Free; end and pause noticed within 5 s | Pauses your own Spotify music |

## 4. Three to five phones

| Case | Do | Pass | Fail |
|---|---|---|---|
| T-041 | Phones 3–5 minimised for 10 min | All five stay live on A's map | Any stuck |
| T-114 tally | Suggest a route, everyone votes | Count matches the votes | Wrong or missing count |
| T-124 vibes | Look at the quick bar; send one from "More" to C only | Bar says "To everyone"; only C gets the other | Others get it |
| T-168 song end | Let a song end | Stops for all, no phone jumps ahead alone | One phone plays another song |
| T-148 / T-151 / T-153 | Two people pick songs at once; the one in control leaves; a sixth phone tries to join | One song everywhere; control passes on; sixth is told "full" | Phones differ |
| T-188 Pro | C (Pro) plays Spotify/YouTube for all, then leaves | Others keep it until the drive ends | Paywall right away |

## 5. Old and new app together (v1.0.38 on B)

| Case | Do | Pass | Fail |
|---|---|---|---|
| T-204 pair | Full drive: join, destination, music, vibe, end — once with A as host, once B | All work both ways | Anything B can no longer do |
| T-204 group | B tries to join a 5-car drive | Refused with a clear message; A's drive is unaffected | Half-joined, or a crash |
| T-205 mixed | In a pair: A sends vibes, changes the destination, starts music | B shows the same within 30 s | B shows another state after 30 s |
| T-206 back | Try to install 1.0.38 over 1.0.39 | Android refuses it, 1.0.39 still works | 1.0.38 installs |

## 6. Payments (test keys, never real money)

| Case | Do | Pass | Fail |
|---|---|---|---|
| T-190 success | Non-Pro account, 3-day pass, pay with the success UPI id | Returns to the app, Pro within 30 s, 3 days | Pro missing after 1 min |
| T-190 failure | Failure UPI id | "Payment failed. Nothing was charged", no Pro | Pro unlocked |
| T-190 cancel while Pro | Start a second purchase, cancel | "Checkout cancelled", days unchanged | "Pro unlocked" |
| T-190 app switch | Pay in the UPI app, come back by the recents button | Pro unlocks, or Restore finds it | Neither works |
| T-190 offline | With Pro, airplane mode, force-stop, open | Still Pro | Locked |
| T-185 refund | Refund that payment in the test dashboard | Pro ends within 2 min of opening the app | Pro stays |

## 7. Release file

- [ ] T-197: `node frontend/scripts/release-gate.js` passes; the APK was built without `-PallowTestUnlock`.
- [ ] T-198: installs over 1.0.38 without uninstalling (same signing key).
- [ ] T-210: SHA-256 of the downloaded APK matches the release notes.
- [ ] T-200: installs on a 64-bit phone and, if 32-bit stays supported, a 32-bit one.
