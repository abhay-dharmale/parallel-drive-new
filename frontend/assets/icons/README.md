# Parallel Drive — Icon Pack v1.0.0

Standalone theme-specific SVG icon library based on the Parallel Drive 2027 visual direction.

## Contents
- `light/` — light-theme SVGs using ink `#0A1230`, cobalt `#1B46F5` and partner moss `#0F4D38`.
- `dark/` — matching geometry using ink `#EEF2FF`, cobalt `#4D74FF` and partner mint `#5CE0A8`.
- `manifest.json` — machine-readable names, labels and theme paths.

## Construction
- 24×24 viewBox, 1.7 px stroke, rounded caps and joins.
- Minimal vector paths; no raster dependencies, embedded fonts, filters or external references.
- Matching light/dark geometry.
- Warning, success and error states use distinct semantic colours.

## Coverage
Navigation, driving, maps, routes, destination, location, session/sharing, privacy, settings, notifications, music playback, queue, waveform, connectivity, feedback, drive vibes/reactions and turn-by-turn maneuvers.

## Usage
Select the matching asset from `light/` or `dark/`. Example: `light/music.svg` or `dark/music.svg`.

These are standalone SVG files. React Native needs an SVG-capable renderer/transformer (for example, an Expo-compatible `react-native-svg` setup); raw SVG files should not be assumed to render through React Native's standard `Image` component.

## Scope
This commit adds assets and documentation only. It does not replace the existing launcher icon, brand logo or modify application components. A separate integration change should wire the chosen assets into the UI after review.

## Inventory
- `home` — Home
- `drive` — Drive
- `drive-thread` — Drive connection
- `road` — Road
- `map` — Map
- `route` — Route
- `destination` — Destination
- `navigate` — Navigate
- `location` — Location
- `compass` — Compass
- `recenter` — Recenter
- `search` — Search
- `settings` — Settings
- `close` — Close
- `back` — Back
- `confirm` — Confirm
- `share` — Share
- `copy` — Copy
- `link` — Link
- `partner` — Partner
- `profile` — Profile
- `timer` — Timer
- `signal` — Signal
- `notifications` — Notifications
- `privacy` — Privacy shield
- `theme` — Theme
- `add` — Add
- `more` — More
- `drive-code` — Drive code
- `music` — Music
- `play` — Play
- `pause` — Pause
- `previous` — Previous
- `next` — Next
- `shuffle` — Shuffle
- `repeat` — Repeat
- `volume` — Volume
- `mute` — Mute
- `video` — Video
- `queue` — Queue
- `waveform` — Waveform
- `bluetooth` — Bluetooth
- `connected` — Connected
- `offline` — Offline
- `warning` — Warning
- `success` — Success
- `error` — Error
- `info` — Info
- `reconnect` — Reconnect
- `jamming` — Jamming
- `low-fuel` — Low fuel
- `pit-stop` — Pit stop
- `coffee` — Coffee
- `food-stop` — Food stop
- `need-break` — Need a break
- `hello` — Hello
- `heart` — Love it
- `laugh` — Laugh
- `restroom` — Restroom
- `finish-flag` — Almost there
- `meet-here` — Meet here
- `heads-up` — Heads up
- `slow-down` — Slow down
- `sparkles` — More
- `turn-left` — Turn left
- `turn-right` — Turn right
- `go-straight` — Go straight
- `u-turn` — U-turn
- `roundabout` — Roundabout
- `keep-left` — Keep left
- `keep-right` — Keep right
- `finish` — Finish
- `speed` — Speed
- `external-link` — Open externally
- `logout` — Log out
- `end-drive` — End drive
