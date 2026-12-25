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
music stopped) and `drive-updates` (DEFAULT: destination/route,
vibe/message, recoveries), plus the existing low-importance
`drive-session` sticky surface. Category `drive-open` with an
"Open Drive" action; body tap also lands on ActiveDrive
(RootNavigator registers the handler; cold-start taps replay via
`getLastNotificationResponseAsync`).

| Kind | Trigger | Dedupe / cooldown |
| --- | --- | --- |
| partner_quiet | No partner fix for ≥ 2 min (disconnect timer + 15s episode check) | Once per episode |
| partner_recovered | Fresh fix after a sent quiet alert | Once, dismisses quiet |
| sync_lost | Own socket/heartbeat unhealthy > 30s continuously | Once per episode |
| sync_recovered | Health returns after a sent sync-lost alert | Once, dismisses sync-lost |
| destination_changed | Partner set/cleared destination (broadcast or reconcile catch-up) | Event dedupe, 10s cooldown |
| route_changed | Route proposal/decision, navigation start/stop/end/arrived | Event dedupe, 10s cooldown |
| partner_ended | Partner ended / session ended (broadcast, reconcile, postgres, heartbeat) | Once per session |
| vibe_message | Vibe or quick message received | 15s cooldown |
| music_stopped | Playing → stopped while backgrounded, still stopped after 8s grace, not own shade pause | 60s cooldown |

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
