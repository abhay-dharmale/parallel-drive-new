# GitHub Release Checklist

Route: signed APK on GitHub Releases first; Play Store later. Same signing key forever — updates install over the old app only if the key matches.

## Before first release (one-time)

- [ ] **Back up the local release keystore + passwords in two separate offline places.** Losing it means no existing install can ever update. Never commit it, never share it.
- [ ] Confirm assetlinks trusts the local signing fingerprint (done in release-pack PR) and verify live after backend deploy: `https://parallel-drive-new.vercel.app/.well-known/assetlinks.json`
- [ ] Staging IDOR script green (`scripts/idor-test/README.md`) against throwaway Supabase + local backend.
- [ ] Device smoke test passed on two phones (below).

## Every release

- [ ] Bump version: `frontend/app.config.js` (`version`, `android.versionCode`), `frontend/android/app/build.gradle` (`versionName`, `versionCode`), `frontend/package.json` (+ lockfile). versionCode must increase every release.
- [ ] **Release gate:** `node frontend/scripts/release-gate.js` passes. `assembleRelease` runs it too and stops on version drift, example settings, or `EXPO_PUBLIC_PRO_TEST_UNLOCK=true`. For a private test APK only: `-PallowTestUnlock=true`; never publish that file.
- [ ] Pull latest main, `cd frontend && npm install` if dependencies changed.
- [ ] Build signed release APK on your machine:

```bash
cd frontend/android
./gradlew assembleRelease
# APK: app/build/outputs/apk/release/app-release.apk
```

- [ ] ARM only: `unzip -l app-release.apk | grep lib/x86` prints nothing. (v1.0.39 failed this: the file still held x86 libraries.)
- [ ] Rename to `parallel-drive-vX.Y.Z.apk` (Obtainium-friendly, version in filename).
- [ ] SHA-256 checksum:

```bash
# Windows PowerShell
Get-FileHash parallel-drive-vX.Y.Z.apk -Algorithm SHA256
# or Git Bash / Linux / macOS
sha256sum parallel-drive-vX.Y.Z.apk
```

- [ ] Install the exact release APK on your phone over the current app (proves same key + upgrade path).
- [ ] Create GitHub Release: tag `vX.Y.Z`, attach APK, paste checksum + notes from template below.
- [ ] Post-release smoke test on two phones (below) using the downloaded release APK, not a local build.

## Two-phone smoke test

- [ ] Phone A creates drive, phone B joins with code; proximity updates both ways.
- [ ] Destination set on A appears on B; routes load; meet navigation (to partner) starts.
- [ ] Audius track plays in sync on both; pause/resume from notification.
- [ ] Vibe sent from A shows correct label on B.
- [ ] Screen off 2 minutes: partner still updates, music keeps playing.
- [ ] End drive from A: B ends too, both back Home, reopening does not resurrect the drive.
- [ ] Join link (`https://parallel-drive-new.vercel.app/join/...`) opens the app, not the browser.

## Release notes template

```markdown
## Parallel Drive vX.Y.Z

Android APK — download `parallel-drive-vX.Y.Z.apk` below and install over any previous version.

SHA-256: `<checksum>`

### What's new
- 

### Known limits
- No live-traffic ETAs (OpenStreetMap routing).
- Spotify/YouTube sync needs Pro; the free core and Audius music work without it.
- Android only, up to 5 cars. No shared song queue: someone picks the next song.
```
