# Background-hours drive + interruption notifications

Amendment to PR #53 (`fix/sync-recovery`). Requirement: partner
location stays visible even if either app is background/minimised
for hours, and interrupted cases produce proper phone
notifications.

## How background location works now

Sender (partner minimised / screen off):

- Background location task (`parallel-drive-background-location`)
  with Android location foreground service / iOS background
  location mode, `pausesUpdatesAutomatically: false`.
- `timeInterval: 10000`, **`distanceInterval: 0`** (was 25). Any
  positive distance interval suppresses fixes from a stationary
  phone indefinitely (Android `minUpdateDistanceMeters`), so a
  parked partner used to go silent and read as "quiet"/offline.
  The foreground watcher had the same bug (`distanceInterval: 10`
  → 0). Broadcast cadence + persist throttle gate what leaves the
  device, not fix delivery.
- A task left running by an older build keeps its old options;
  the first `ensureBackgroundUpdates` of each process restarts an
  already-running task once so current options apply.
- Durable `session_locations` upsert: every 15s moving, 30s
  parked (known speed < 1.5 m/s). Throttle timestamp is persisted
  in AsyncStorage so headless JS contexts cannot upsert on every
  10s fix.
- Fail-closed session verification (audit F3) still runs before
  every background broadcast/write, but only when the fix would
  actually send something (cadence/persist gates first) — steady
  state verification is capped at max(broadcast, persist) rate
  instead of every fix.
- Battery-optimisation exemption: state-checked at every drive
  start, ask throttled to once/24h, and the settings intent no
  longer fires if the user minimised during the settle wait.

Viewer (minimised for hours, then returns):

- Foreground return (PR #53 resync, unchanged) **plus** a direct
  one-round-trip re-seed from the partner's durable
  `session_locations` row and an own-fix refresh +
  background-task re-ensure (`refreshLocationSharingOnForeground`,
  which also repairs an OEM-killed background task). Partner puck
  is live from the durable row without waiting for the
  heartbeat→poll chain; reconcile/heartbeat/probe converge the
  rest. The re-seed never rewinds the fix watermark.
- While the viewer stays minimised, broadcasts keep arriving
  (location FGS holds the process) and the heartbeat persisted-row
  poll remains the fallback for total broadcast loss.

Honest last-seen: fix age > 15s reads stale ("Last seen …"),
> 60s paused, > 120s offline (puck hides, partner-quiet alert
fires). A force-stopped / OEM-killed partner therefore shows
last-seen truth, never a fake live puck.

## Interruption notifications (local, expo-notifications)

Pure policy: `frontend/src/services/interruptionNotifications.ts`
(unit-tested). Presentation:
`interruptionNotificationService.ts`. Wiring: `AppContext.tsx`.
Permission is requested at drive start (existing flow); denial =
silent no-op, never re-nagged mid-drive. Android channels:
`drive-alerts` (HIGH: partner quiet, sync lost, drive ended,
music stopped, lease expiring) and `drive-updates` (DEFAULT: destination/route,
vibe/message, recoveries), plus the existing low-importance
`drive-session` sticky surface. Category `drive-open` with an
"Open Drive" action; body tap also lands on ActiveDrive
(RootNavigator registers the handler; cold-start taps replay via
`getLastNotificationResponseAsync`).

| Kind | Trigger | Dedupe / cooldown |
| --- | --- | --- |
| partner_quiet | A member's fix ≥ 2 min old (disconnect timer + 5s episode check over the whole roster) | Once per episode per member; ≥2 quiet at once collapse into ONE aggregated notice naming them (individual notices dismissed) |
| partner_recovered | Fresh fix after a sent quiet alert | Once per member, dismisses their quiet (aggregate updates while ≥2 remain quiet; last-but-one recovery names who is still paused) |
| participant_joined | Roster diff gains a member (any convergence path: broadcast, reconcile, heartbeat, postgres_changes) | Event dedupe per occurrence, 15s cooldown per member; first roster per session is baseline (recovery never spams) |
| participant_left | Roster diff loses a member | Same; supersedes that member's quiet alert |
| sync_lost | Own socket/heartbeat unhealthy > 30s continuously | Once per episode (session-level, any group size) |
| sync_recovered | Health returns after a sent sync-lost alert | Once, dismisses sync-lost |
| destination_changed | A driver set/cleared destination (broadcast; reconcile catch-up is honestly "A driver" in a group — no persisted author) | Event dedupe, 10s cooldown per actor, attributed to the actor |
| route_changed | Route proposal/decision, navigation start/stop/end/arrived | Event dedupe, 10s cooldown per actor, attributed |
| partner_ended | Host ended / session ended (broadcast, reconcile, postgres, heartbeat) | Once per session; host named in a group, expiry reasons named as themselves |
| vibe_message | Vibe or quick message received (targeted vibes drop for non-targets; copy says "to everyone" vs sent-to-you in a group) | 15s cooldown per sender |
| music_stopped | Playing → stopped while backgrounded, still stopped after 8s grace, not own shade pause | 60s cooldown |
| lease_expiring | Drive end (6h lease / scheduled / 24h cap) within 15 min, app backgrounded (5s episode check) | Once per end time; extending earns the new end its own warning; foreground prompt suppresses without consuming |

Group drives (3–5): identifiers and cooldowns are per participant
(`pd-interruption-<kind>-<userId>`) so drivers' notices coexist
instead of replacing/silencing each other; bodies carry the group
summary ("4 drivers · nearest Ana 1.2 km · 2 live · 1 stale").
2-driver copy/identifiers are unchanged. Every notice keeps the
`drive-open` category + `screen: ActiveDrive` payload, so a tap
(body or Open Drive action) lands on the drive.

Rules: **none while foreground** (in-app toasts/state own the
foreground; foreground episodes do not consume the once-flag, so
backgrounding inside an episode still alerts). Partner presence
flapping (`partnerConnected: false`) deliberately does **not**
notify — a minimised partner's heartbeat can lapse while their
location task is healthy, and "partner left" would be a false
alarm in exactly the background-hours case.

## Request counts (steady state, per device-hour, backgrounded)

No new steady-state network. Notifications and episode checks are
local timers/policy only.

- Background fixes: ≤ 360/hr (10s). Broadcasts: cadence-gated,
  ≤ 240/hr parked (15s), less when far/weak. Durable upserts:
  240/hr moving, 120/hr parked. Session-verify SELECTs: only on
  fixes that broadcast or persist, ≤ 240/hr (was 360/hr).
- Viewer heartbeat: unchanged 20s (180/hr) + persisted-row poll
  only when broadcasts are stale (existing S1 gate).
- Foreground return (one-off, deduped 5s): +1 partner-row SELECT,
  +1 own broadcast, +1 own upsert on top of PR #53's heartbeat +
  reconcile + probe.

## Acceptance tests

Emulator (two instances or one + a second device/account):

1. Start a drive, partner joins, both see live pucks.
2. Minimise partner app, screen off (emulator: send to
   background + `adb shell input keyevent 26`), move partner
   location (extended controls / `geo fix`) every minute.
   Viewer puck age stays < 1 min for 1h (spot-check at 5/30/60
   min); parked partner (no movement) also stays < 1 min.
3. Minimise viewer app for 1h with partner moving; reopen.
   Partner puck shows a fix < 1 min old within 5s of foreground.
4. While viewer minimised: partner changes destination, sends a
   vibe, stops music, ends drive → each produces exactly one
   notification; tapping it opens ActiveDrive (or Home after
   end). Repeat destination change twice in 10s → one notice.
5. Airplane-mode the viewer > 30s while minimised → one
   sync-lost notice; restore → one sync-recovered notice.
6. Stop partner location updates (airplane mode) > 2 min while
   viewer minimised → one partner-quiet notice; restore → one
   partner-recovered notice.
6b. Group (3+ devices/emulators): minimise viewer; one member
   goes quiet > 2 min → one named quiet notice with group
   summary. A second member goes quiet → the shade shows ONE
   aggregated "2 drivers' locations paused" notice naming both
   (no stack). First member recovers → recovery names the other
   as still paused. While viewer minimised: a member joins and
   another leaves → one joined + one left notice each, tap opens
   ActiveDrive. Two members send vibes within 15s → both notify
   (per-sender cooldown); a targeted vibe notifies only its
   target. A non-legacy member changes destination/route → the
   notice names that member, not the legacy partner.
7. Foreground equivalents of 4–6 → in-app state/toasts only, no
   system notifications.
8. Deny notification permission → drive works, no notices, no
   re-ask mid-drive. Grant later in settings → notices resume
   next drive.

Real phones (required before merge claim): repeat 2–6 on two
physical Android phones, including the aggressive-OEM device
(Vivo): partner minimised + screen off 1h (puck age < 1min),
viewer minimised 1h (return live < 5s), battery exemption
granted and declined variants, music playing through the
minimise. iOS: background location "Always" granted/denied
variants if an iPhone is available.

## Honest limits

- **Force-stop cannot be overcome.** If the user force-stops the
  app (or the OEM kills it despite the foreground service +
  battery exemption), no local code runs: no location, no
  notifications from that device. The partner sees honest
  last-seen/offline; the killed device's user sees state converge
  on next launch (session recovery + reconcile). Only a server
  push (FCM/APNs) could notify a killed app — not in this PR.
- Background location permission denied ("while in use" only):
  sharing stops when minimised; partner sees last-seen. The app
  asks at drive start and does not nag.
- Notification permission denied: no interruption notices;
  in-app state on return is the record.
- Doze/OEM timer throttling can delay the 15s episode check and
  heartbeat while screen-off; the location FGS mitigates but
  does not guarantee timer punctuality on every OEM build.
- Music-stopped cannot distinguish every cause: a partner pause
  and a playback failure both notify (by design); own shade
  pause is suppressed, track-end/next-track is grace-filtered.
