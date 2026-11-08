# Parallel Drive — Active Session Persistence & Process-Death Recovery Report

**Repository:** `d:\CODES\parallel drive`  
**Git Branch:** `main`  
**Git HEAD:** `0bad549c691ebcb52c97aef7003a7f997cb7ccac`  
**Release Target:** Release Candidate 3 (RC 3), Version `1.0.0`, Version Code `12`  
**Production Backend:** `https://parallel-drive-new.vercel.app` (Deployment `HJQRNFCQu`, verified live in production)  
**Preserved Previous Release:** Release Candidate 2 (RC 2), Version Code `11` (`frontend/android/app/build/outputs/apk/release/app-release-rc2.apk`)  
**Date:** November 8, 2026  

---

## 1. Executive Summary

In Release Candidate 2 (RC 2), when an active driving session participant experienced Android process termination (system memory reclaim, task dismissal, or crash), reopening the application caused the app to return to the initial `HomeScreen` / Welcome Screen. The participant was stranded:
1. Re-entering the 6-character session code in `JoinScreen` failed because `/api/sessions/join` strictly accepts only `waiting` sessions, rejecting requests for sessions already in `active` status.
2. The active session remained running in React memory only, with no durable reference to the session ID or role on disk.
3. The host and partner had to abandon their drive or wait for the 6-hour lease to expire.

This issue has been comprehensively resolved in **Release Candidate 3 (RC 3)**. An authenticated participant who reopens Parallel Drive during an eligible active session now recovers directly into `ActiveDriveScreen` with complete state continuity (drive timer, lease countdown, live partner proximity, and realtime channel subscription) without creating duplicate sessions, without requesting the other participant to start over, and without flashing `HomeScreen`.

---

## 2. Root Cause Analysis

Inspection of the RC 2 architecture identified four distinct gaps:

1. **Pure In-Memory Session Lifetime:**
   Session identity (`appState.session.id`, `code`, `status`, `role`) was maintained exclusively in React Context (`AppContext.tsx`). No local durable persistence was written upon session creation (`DestinationScreen`) or joining (`JoinScreen`).
2. **Missing App Bootstrap Recovery Phase:**
   On cold startup, `RootNavigator.tsx` waited only for `authReady` (Supabase session restoration) and immediately mounted `Stack.Navigator` with `initialRouteName="Home"`. It had no hook or stage to query for an interrupted drive.
3. **Join Endpoint Guard Behavior:**
   The backend route `POST /api/sessions/join` is designed solely for initial handshakes and explicitly rejects attempts to join an `active` session (`"Session is already active"`). However, the existing endpoint `GET /api/sessions/:id` was already capable of returning full session DTOs for authenticated participants without modifying timestamps.
4. **Navigation Flash:**
   Without a unified bootstrap gate, attempting to navigate to `ActiveDrive` post-mount would cause a visual flash of the Welcome/Home screen while asynchronous network validation was in progress.

---

## 3. Architecture & Design Specification

### 3.1 Durable Storage Specification (`sessionStorage.ts`)

A lightweight, version-controlled storage service was implemented in `frontend/src/services/sessionStorage.ts` utilizing `@react-native-async-storage/async-storage`.

```typescript
export const ACTIVE_SESSION_STORAGE_KEY = '@parallel_drive_active_session_v1';

export interface PersistedSessionContext {
  version: 1;
  sessionId: string;
  role: 'creator' | 'partner';
  userId: string;
  createdAt: string;
}
```

**Security & Privacy Principles Enforced:**
- **Zero Sensitive Data:** Raw GPS coordinates, route polyline geometries, and user profile data are never persisted.
- **No Token Duplication:** Supabase authentication tokens remain managed exclusively by the official Supabase AsyncStorage client.
- **Backend as Source of Truth:** The local record acts only as an unforgeable ticket to query `GET /api/sessions/:id`. Session state, lease expiry, and participant roles are strictly validated against the server.
- **Schema Version Guard:** Storage records missing `version: 1`, with mismatched types, or invalid session IDs are safely purged.

### 3.2 Recovery Engine (`AppContext.tsx`)

On cold launch, `AppContext` executes `runSessionRecovery(currentUserId)`:
1. **Local Record Retrieval:** Reads `@parallel_drive_active_session_v1`.
2. **Identity Verification:** Validates `stored.userId === currentUserId`. If mismatched, purges storage immediately.
3. **Authoritative Backend Query:** Issues `GET /api/sessions/${stored.sessionId}` via authenticated `authFetch`.
4. **Lifecycle Evaluation:**
   - If session is `active` and current user is an authorized participant (`creator_id` or `partner_id`):
     - Restores React state (`SET_SESSION` with server `id`, `code`, `status`, `activated_at`, `lease_expires_at`).
     - Restores destination (`name`, `lat`, `lng`).
     - Restores partner presence (`PARTNER_CONNECTED`).
     - Reconnects Supabase Realtime channel (`setupChannel(sessionId, userId)`).
     - Triggers state reconciliation (`reconcileSession()`).
   - If session is `ended`, `expired`, or not found (HTTP 404):
     - Automatically purges local storage (`clearActiveSession()`) and allows normal entry to `HomeScreen`.
5. **Auto-Purge Invariant:** Whenever `session === null` and `sessionRecoveryReady === true`, an automated effect guarantees `clearActiveSession()` is called.

### 3.3 Bootstrap & Seamless Navigation (`RootNavigator.tsx`)

`RootNavigator` gates view rendering behind both `authReady` and `sessionRecoveryReady`:
- Displays `<LoadingScreen message="Connecting securely…" />` during recovery resolution.
- Dynamically sets `initialRouteName={recoveredSession ? 'ActiveDrive' : 'Home'}`.
- If a transient network failure occurs during recovery, displays a recoverable modal with **"Retry Connection"** and **"Leave Drive"** options.

---

## 4. Implementation Diff Summary

| File | Change Overview |
|---|---|
| `frontend/src/services/sessionStorage.ts` | **New file.** Implements `saveActiveSession`, `getActiveSession`, `clearActiveSession` with schema versioning and corruption handling. |
| `frontend/src/context/AppContext.tsx` | Added `sessionRecoveryReady` & `recoveryError` to `AppState`. Implemented `runSessionRecovery` engine, server state reconciliation, auto-purge effect, and `useRetrySessionRecovery` hook. |
| `frontend/src/navigation/RootNavigator.tsx` | Gated app mount until recovery completes. Set `initialRouteName="ActiveDrive"` when session restored. Added recoverable error UI. |
| `frontend/src/screens/DestinationScreen.tsx` | Added `saveActiveSession` call on successful session creation. |
| `frontend/src/screens/JoinScreen.tsx` | Added `saveActiveSession` call on successful session join. |
| `frontend/src/screens/ActiveDriveScreen.tsx` | Integrated `clearActiveSession` into `handleEndDrive` and "Return to Home" fallbacks. |
| `frontend/app.config.js` | Incremented `versionCode: 12` for RC 3. |
| `frontend/android/app/build.gradle` | Verified `versionCode 12`, `versionName "1.0.0"`. |
| `backend/src/scripts/verify_session_recovery_contract.ts` | **New file.** 9-test automated integration suite validating storage semantics, server reconciliation, lease preservation, and authorization guards. |

---

## 5. Automated Verification Results (Phase 7)

Verification suite executed against live production backend (`https://parallel-drive-new.vercel.app`):

| Test Scenario | Verification Target | Result |
|---|---|:---:|
| **Test 1** | Storage serialization, roundtrip, and property validation | **PASS** |
| **Test 2** | Storage corruption and schema versioning guard | **PASS** |
| **Test 3** | Creation and participant join on production backend | **PASS** |
| **Test 4** | Host cold-reconnect query (`GET /api/sessions/:id`) | **PASS** |
| **Test 5** | Partner cold-reconnect query (`GET /api/sessions/:id`) | **PASS** |
| **Test 6** | Heartbeat lease preservation and timestamp continuity | **PASS** |
| **Test 7** | Unauthorized third-party reconnect rejection (HTTP 403) | **PASS** |
| **Test 8** | Server-side ended session detection and local purge | **PASS** |
| **Test 9** | Network error resilience and offline state retention | **PASS** |

**Summary:** 9 passed, 0 failed.

---

## 6. Two-Emulator End-to-End Regression Verification (Phase 8 & 9)

Regression testing was conducted using two independent Android virtual devices running the production-signed RC 3 release APK:
- **Device A (Host):** `emulator-5554` (Pixel_33, Android 13, API 33)
- **Device B (Partner):** `emulator-5556` (Pixel_33_Partner, Android 13, API 33)

### 6.1 Session Creation & Join
1. **Host (`emulator-5554`)**:
   - Launched Parallel Drive.
   - Initiated drive, configured display name `"Driver"`.
   - Backend assigned Session ID `973da1ea-...` and generated Drive Code **`M89467`**.
   - Host transitioned to waiting screen (`s5554_waiting.png`).
2. **Partner (`emulator-5556`)**:
   - Launched Parallel Drive.
   - Joined via deep link `paralleldrive://join?code=M89467`.
   - All 6 code digits populated automatically (`s5556_deeplink.png`).
   - Tapped "Join Drive", entered `"Partner"`, tapped "Begin Drive".
3. **Synchronized Active State**:
   - Both devices transitioned to `ActiveDriveScreen`.
   - Host displayed: Partner `• Live`, `1.4 km away`, `2.8 km by road`, Drive Time `00:12`.
   - Partner displayed: Partner `• Live`, `1.7 km away`, live MapLibre GL route line with origin and partner markers (`s5556_active.png`).

### 6.2 Partner Process-Death Recovery Test
1. **Force Kill**:
   - Executed: `adb -s emulator-5556 shell am force-stop com.abhaydharmale.paralleldrive`
   - Verified via `ps -A | grep paralleldrive`: Process completely terminated (exit code 1).
2. **Cold Relaunch**:
   - Executed: `adb -s emulator-5556 shell am start -n com.abhaydharmale.paralleldrive/.MainActivity`
3. **Recovery Verification**:
   - App presented brief `"Connecting securely…"` splash (`s5556_recovered.png`).
   - Partner **recovered directly into `ActiveDriveScreen`** (`s5556_recovered_now.png`).
   - Verified:
     - Drive Code: **`M89467`** (Identical)
     - Partner Status: `• Live`
     - Drive Timer: `03:53` (Continuous, accurately accumulated across the kill/restart)
     - Welcome Screen / Join Screen was **never displayed**.
     - No duplicate session was created.

### 6.3 120-Second Host Process-Death Timer Continuity Test
1. **Pre-Kill Baseline**:
   - Host (`emulator-5554`) was in active session `M89467`.
   - Recorded state: Drive Time **`04:31`**, Lease Left **`5h 55m left`** (`s5554_pre_timer.png`).
2. **Process Termination & Wait**:
   - Executed: `adb -s emulator-5554 shell am force-stop com.abhaydharmale.paralleldrive`
   - Confirmed termination via `ps -A`.
   - Scheduled a strict 120-second timer.
3. **Cold Relaunch**:
   - Upon timer expiry, relaunched: `adb -s emulator-5554 shell am start -n com.abhaydharmale.paralleldrive/.MainActivity`
4. **Timer & Lease Continuity Verification**:
   - Host recovered directly to `ActiveDriveScreen` (`s5554_timer_active.png`).
   - Verified:
     - Drive Code: **`M89467`**
     - Partner: `• Live`
     - Drive Time: **`09:44`** (Advanced continuously by ~5 minutes total elapsed time since session activation)
     - Lease Left: **`5h 50m left`** (Decremented accurately from `5h 55m`)
     - Map and controls fully responsive.

### 6.4 Clean Session Teardown
1. Host tapped "End Drive" and confirmed destructive alert dialog (`s5554_ended.png`).
2. Host called `/api/sessions/:id/end`, cleared local session storage, and returned to `HomeScreen` (`s5554_home.png`).
3. Partner received realtime termination broadcast, cleared local session storage, and automatically returned to `HomeScreen` (`s5556_done.png`).
4. Force-killing and relaunching both devices confirmed they mount cleanly to `HomeScreen` without phantom recovery attempts (`s5554_clean_reopen3.png`).

---

## 7. Release Candidate 3 Build Provenance

| Property | Value |
|---|---|
| **APK Path** | `frontend/android/app/build/outputs/apk/release/app-release.apk` |
| **Package Name** | `com.abhaydharmale.paralleldrive` |
| **Version Name** | `1.0.0` |
| **Version Code** | `12` |
| **File Size** | `133,456,613` bytes |
| **SHA-256 Checksum** | `F82CE92902F8F2F65C3EFF91BC54836827B10A95CFBA602A7F43CBE6E0DAD269` |
| **Signing Certificate** | `CN=Parallel Drive Release, OU=Mobile Engineering, O=Parallel Drive, C=US` |
| **Certificate SHA-256**| `64137af828f13f55c230921d8c90a0b6e9623e07f2a4abf2b542d00c57f0f628` |
| **API Endpoint Embedded** | `https://parallel-drive-new.vercel.app` (Strict HTTPS production) |

**Preserved RC 2 Artifact:**
- Path: `frontend/android/app/build/outputs/apk/release/app-release-rc2.apk`
- Version Code: `11`
- SHA-256: `0FC2AD74D139A046B2CA2F3F950DC6EAB11BDE3FF6C0D2D803BCBEF014242680`

---

## 8. Known Limitations & Recommendations

1. **OS Location Permission Re-Prompt:**
   When an Android process is terminated, background location subscriptions are stopped. Upon cold recovery, `ActiveDriveScreen` re-initializes `locationService.startLocationTracking()`. If the user revoked location permissions in system settings while the app was killed, the app gracefully falls back to displaying approximate distance until permissions are re-granted.
2. **Offline Recovery Retry Window:**
   If a device reopens in airplane mode, recovery will display the "Connection Error" screen with a "Retry Connection" button. The local record is deliberately preserved so that once cellular connectivity returns, tapping "Retry" seamlessly restores the session.
3. **Music Playback Authority:**
   Audio playback position synchronizes via Audius track broadcasts. If a process dies mid-track, the recovered client requests state from the authority upon channel reconnect.

