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
| T-210 update | Install over 1.0.39 while a drive is running, open the app | Same drive, same user, Pro unchanged | New user, or drive gone |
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
| T-206 back | Try to install 1.0.39 over 1.0.40 | Android refuses it, 1.0.40 still works | 1.0.39 installs |

## 6. Payments (test keys, never real money)

| Case | Do | Pass | Fail |
|---|---|---|---|
| T-190 success | Non-Pro account, 3-day pass, pay with the success UPI id | Returns to the app, Pro within 30 s, 3 days | Pro missing after 1 min |
| T-190 failure | Failure UPI id | "Payment failed. Nothing was charged", no Pro | Pro unlocked |
| T-190 cancel while Pro | Start a second purchase, cancel | "Checkout cancelled", days unchanged | "Pro unlocked" |
| T-190 app switch | Pay in the UPI app, come back by the recents button | Pro unlocks, or Restore finds it | Neither works |
| T-190 offline | With Pro, airplane mode, force-stop, open | Still Pro | Locked |
| T-185 refund | Refund that payment in the test dashboard | Pro ends within 2 min of opening the app | Pro stays |

## 7. Full audit 2026-12-29: arrow, long drives, links

Do the arrow cases outdoors, on foot unless it says driving.

| Case | Do | Pass | Fail |
|---|---|---|---|
| N-01 rotate | Meet mode, B 50 m away, stand still, turn slowly in a full circle | Arrow keeps pointing at B, settles within 1 s | Lags, stops short, or points 45° off |
| N-02 distances | Walk to B; look at 300, 100, 50, 25 and 10 m | Distance falls; close up it says "very close, look around" | Arrow spins or points wrong when close |
| N-03 B moves | B walks toward you, away, crosses the road, stands on the other side | Arrow follows within 5 s | Points at the old place |
| N-04 driving | Drive past B at 20 km/h or more, passenger holds the phone | Arrow follows the car's direction, not how the phone is held | Jumps when the phone turns |
| N-05 magnet | Hold the phone near a car speaker or magnet | "Wave phone in a figure-8" or no arrow | Confident wrong arrow |
| N-06 stale | B in airplane mode for 15, 60 and 120 s | Arrow fades, "last seen" shown, then no arrow | Old arrow looks live |
| N-07 indoors | Basement or covered parking | "GPS weak" shown | Exact-looking arrow |
| N-08 group | 3+ phones: pick each driver, then meet | Arrow and distance change to the picked driver | Points to another driver |
| N-09 battery | 30 min drive, screen on, then 30 min off; note battery % | Screen-off use clearly lower | Same drain with screen off |
| L-01 extend | Leave a test drive running 5 h 50 min; host opens the app | Asked to extend; after it the drive goes on past 6 h | No question, or drive ends |
| L-02 not host | Same moment on the other phone in a group | Told that only the host can extend | A button that fails |
| L-03 link | During a drive, tap an invite for another drive | Stays in the drive, says you are already driving | Join screen covers the drive |
| L-04 same link | Tap the same invite twice, once with the app closed | Join opens both times | Nothing happens |
| L-05 vibes | Two different vibes within 1 s | Both arrive | One is lost |
| M-01 group music | 3 phones, first partner offline: pause, resume, seek | The rest stay in step | They drift apart |
| M-02 clock | One phone's clock set 1 min wrong, seek | Same place on all phones | Off by a second or more |
| D-01 route pick | Join, choose a place, pick route 2, drive 500 m before confirming | Route 2 stays picked | Jumps back to route 1 |

## 8. Release file

- [ ] T-197: `node frontend/scripts/release-gate.js` passes; the APK was built without `-PallowTestUnlock`.
- [ ] T-198: installs over 1.0.39 without uninstalling (same signing key).
- [ ] T-210: SHA-256 of the downloaded APK matches the release notes.
- [ ] T-200: installs on a 64-bit phone and, if you have one, a 32-bit phone.

## 9. Design audit 2026-12-30

| Case | Do | Pass | Fail |
|---|---|---|---|
| P-01 invite | Uninstall, install, tap an invite link | Privacy sheet first, then Join with the code filled in; not asked again on Home | Join opens with no sheet |
| P-02 note | Drive with 3 or more people, open More, type a note | The note and its send button stay above the keyboard | Keyboard covers them |
| P-03 long note | Send an 80-letter note to a phone on Drive, then one on Music | Readable, stays about 7 seconds | Cut off with "…" |
| P-04 small phone | Smallest phone you have, largest text: Home, Where to?, search a place | Start a drive, Start driving and the results can all be seen | A button or result is out of reach |
| P-05 keyboard gap | On Where to?, Join and the name screen, open and close the keyboard | No empty strip is left under the button | Button stays raised |
| P-06 loading | Dark mode, force-stop during a drive, open | "Parallel Drive" is readable | Name nearly invisible |
| P-07 meet time | Meet the same person three times from the same spot | About the same minutes each time | 2 min once, 5 min next |
