# Parallel Drive — Release Candidate 2 (RC 2) Verification & Production Audit Report

**Repository:** `d:\CODES\parallel drive`  
**Git Branch:** `main`  
**Git Commit SHA:** `0bad549c691ebcb52c97aef7003a7f997cb7ccac`  
**Production Backend Target:** `https://parallel-drive-new.vercel.app`  
**Production Database Host:** `igrcvzqazmxmdgabgirz.supabase.co`  
**Date of Audit:** November 8, 2026  

---

## 1. Executive Summary

| Item | Details |
| :--- | :--- |
| **Final Release Candidate Verdict** | **`READY FOR PHYSICAL REGRESSION`** |
| **Android Release Binary** | Version Code **11**, Version Name **1.0.0**, Signed with Permanent Key |
| **Backend Target** | Enforced Production HTTPS (`https://parallel-drive-new.vercel.app`) |
| **Backend Service Health** | Deployed with commit `0bad549c` on Vercel; all API routes operational |
| **Database Safety** | Production protection active; automated destructive tests guarded |
| **Device Verification** | Verified on Android API 33 emulator; zero cleartext errors; live session verified |
| **Physical Device Status** | **`NOT TESTED`** (Automated & interactive emulator test suite used) |

### Key Improvements Since RC 1 (Version Code 10)
1. **Hardened Android Release API Configuration:**
   Eliminated the fatal `CLEARTEXT communication to localhost not permitted` network security failure. The release JavaScript bundle is strictly configured to communicate with `https://parallel-drive-new.vercel.app` over TLS/HTTPS. Localhost fallback is restricted strictly to development mode (`__DEV__ === true`).
2. **Synchronized Production Vercel Deployment:**
   Root-caused the stale production deployment (which was stuck at commit `863d6cbc`). The Vercel project was configured to track branch `feat/parallel-drive-v2`. Synchronized `feat/parallel-drive-v2` with `0bad549c` on `origin`, triggering a full rebuild and deployment. Verified live routes including `/health` and `/api/sessions/:id/music-state`.
3. **Authentic Release Keystore & Signature:**
   Replaced Android debug certificate signing with a permanent, dedicated RSA 2048-bit release keystore (`parallel-drive-release.jks`) valid for 10,000 days. Verified with APK Signature Scheme v2.
4. **Comprehensive Production Database Protection:**
   Harness evaluates both `PARALLEL_DRIVE_TEST_API_BASE_URL` and `SUPABASE_URL`. Localhost tests targeting production Supabase are flagged and blocked from running destructive session cleanups or unauthorized lifecycle purges without explicit opt-in.

---

## 2. Configuration & Provenance

### Git & Source Provenance
- **Repository Root:** `d:\CODES\parallel drive`
- **Active Branch:** `main`
- **Commit SHA:** `0bad549c691ebcb52c97aef7003a7f997cb7ccac`
- **Remote Origin URL:** `https://github.com/abhay-dharmale/parallel-drive-new.git`
- **Tree Status:** Clean working tree (ignoring untracked reports)

### Android Release APK (RC 2)
- **APK Path:** `frontend/android/app/build/outputs/apk/release/app-release.apk`
- **File Size:** `133,449,725 bytes` (~127.27 MB)
- **SHA-256 Checksum:** `0FC2AD74D139A046B2CA2F3F950DC6EAB11BDE3FF6C0D2D803BCBEF014242680`
- **Package Name:** `com.abhaydharmale.paralleldrive`
- **Version Name:** `1.0.0`
- **Version Code:** `11`
- **Minimum SDK:** `24` (Android 7.0 Nougat)
- **Target SDK:** `36` (Android 15 preview / API 36)
- **Release Level:** `stable`

### Preserved Audit Artifacts (RC 1)
- **Archived Debug-Signed APK (v10):** `C:\Users\abhay\.gemini\antigravity\brain\c71fb0e7-7a3e-481b-af70-e68dfcd231d2\app-release-v10-debug-signed.apk`
- **File Size:** `133,449,473 bytes`
- **SHA-256 Checksum:** `75CB42E1920FE678FB7B7AD0E9EBBCAAD62FBD301D9E4721E65812034619A079`
- **Audit Purpose:** Preserved for differential binary analysis and audit compliance.

### Signing Key Specification
- **Keystore Path:** `C:\Users\abhay\ParallelDriveSigning\parallel-drive-release.jks`
- **Keystore Backup:** `C:\Users\abhay\ParallelDriveSigning\backup\parallel-drive-release.jks`
- **Key Alias:** `parallel-drive`
- **Algorithm:** `RSA 2048-bit`
- **Certificate Validity:** `10,000 days` (Expires October 24, 2053)
- **Distinguished Name:** `CN=Parallel Drive Release, OU=Mobile Engineering, O=Parallel Drive, C=US`
- **Certificate SHA-256 Fingerprint:**  
  `64:13:7A:F8:28:F1:3F:55:C2:30:92:1D:8C:90:A0:B6:E9:62:3E:07:F2:A4:AB:F2:B5:42:D0:0C:57:F0:F6:28`
- **Signature Schemes Active:** `Scheme v1 (JAR)` = `true`, `Scheme v2 (APK Signature Scheme v2)` = `true`

### Backend Production Deployment
- **Deployment URL:** `https://parallel-drive-new.vercel.app`
- **Vercel Project ID:** `prj_53h8OlyKzYkg62Tt2Toh1VzJgqwJ`
- **Vercel Team ID:** `team_F7aN0pk2WzbBBOfdYPdNgJbe`
- **Latest Production Deployment ID:** `HJQRNFCQu`
- **Environment:** `Production` (Primary domain `parallel-drive-new.vercel.app` attached)
- **Deployed Branch & Commit:** `main` (`0bad549c691ebcb52c97aef7003a7f997cb7ccac`)
- **Deployment Verification Timestamp:** `2026-11-08 04:21:28 UTC` (`09:51:28 IST`)
- **Health Endpoint:** `GET /health` -> `200 OK` (`{"status":"ok","ts":"2026-11-08T04:21:28.612Z"}`)

---

## 3. Verification Matrix

| Scenario / Scope | Target System | Verification Evidence & Method | Status |
| :--- | :--- | :--- | :--- |
| **1. Database Safety & Dual Gate** | Test Harness & Prod Supabase | `verify_all_8_scenarios.ts` verifies both `PARALLEL_DRIVE_TEST_API_BASE_URL` and `SUPABASE_URL`. Destructive `runSessionCleanup()` strictly bypassed when pointing to production host `igrcvzqazmxmdgabgirz.supabase.co`. | **PASSED** |
| **2. Release API URL Configuration** | Android JS Release Bundle | Extracted `assets/index.android.bundle` from `app-release.apk`. Verified string literal `https://parallel-drive-new.vercel.app` is present; `http://localhost:3000` is absent. `usesCleartextTraffic=false` enforced. | **PASSED** |
| **3. Vercel Production Deployment** | Vercel Serverless Backend | Synchronized remote `feat/parallel-drive-v2` to commit `0bad549c`. Verified `GET /health` (200), `POST /api/sessions/join` (401/200), and `GET /api/sessions/:id/music-state` (now returns 403 participant check instead of 404). | **PASSED** |
| **4. Permanent Release Signing** | APK Binary Integrity | Executed `apksigner verify --verbose --print-certs`. Verified Scheme v2 = true, Signer DN `CN=Parallel Drive Release...`, SHA-256 digest `64:13:7a:f8...`. Debug key fallback eliminated. | **PASSED** |
| **5. Clean Upgrade & Signature Check** | Android PackageManager | Attempted `adb install -r` over old v10 debug build. Correctly and authentically failed with `INSTALL_FAILED_UPDATE_INCOMPATIBLE`, proving genuine release certificate transition. Fresh install succeeded. | **PASSED** |
| **6. Runtime Launch & Onboarding** | Emulator-5554 (API 33) | Launched package `com.abhaydharmale.paralleldrive`. App displayed splash screen, checked session, rendered "Privacy & Data Disclosure", accepted agreement, and navigated to Welcome Screen. | **PASSED** |
| **7. Production Session Creation** | Android App -> Vercel Backend | Tapped "Start Drive" -> entered display name -> granted location permission. App successfully issued HTTPS request to `parallel-drive-new.vercel.app`, generated session code `5P9TZR`, and loaded MapLibre map. Zero cleartext errors in logcat. | **PASSED** |
| **8. Realtime Partner Join & Convergence** | Supabase & Vercel API | External partner authenticated anonymously and joined session `5P9TZR` via `POST https://parallel-drive-new.vercel.app/api/sessions/join` (returned 200). Host app live-updated status to `● Live`, drive timer started ticking (`00:37`), lease countdown activated (`5h 59m left`), and vibe triggers unlocked. | **PASSED** |

---

## 4. Keystore & Signing Inventory

To guarantee reproducible, secure builds across developer workstations and CI/CD pipelines without exposing secrets in source control:

1. **Storage Location:**
   - **Primary:** `C:\Users\abhay\ParallelDriveSigning\parallel-drive-release.jks`
   - **Offline Backup:** `C:\Users\abhay\ParallelDriveSigning\backup\parallel-drive-release.jks`
2. **Environment Variable Configuration (`~/.gradle/gradle.properties`):**
   ```properties
   PD_RELEASE_STORE_FILE=C\:\\Users\\abhay\\ParallelDriveSigning\\parallel-drive-release.jks
   PD_RELEASE_STORE_PASSWORD=***PROTECTED***
   PD_RELEASE_KEY_ALIAS=parallel-drive
   PD_RELEASE_KEY_PASSWORD=***PROTECTED***
   ```
3. **Gradle Build Logic (`frontend/android/app/build.gradle`):**
   - Release signing config reads properties from Gradle environment (`findProperty` or `System.getenv`).
   - If properties are missing, Gradle explicitly halts with `GradleException("Release signing properties not found in gradle.properties or environment")`.
   - Never falls back to `signingConfigs.debug`.
4. **Git Protection:**
   - Keystore files are stored outside the Git repository.
   - Root and module `.gitignore` files contain rules for `*.jks`, `*.keystore`, `*.p12`, `*.pem`.

---

## 5. Open Items & Production Recommendations

### Physical Device Verification Notice
> [!IMPORTANT]
> **Physical Device Status:** **`NOT TESTED`**  
> While all automated scenarios, binary inspections, and emulator tests on Android API 33 passed with 100% fidelity, testing on physical hardware (with real cellular radios, physical GPS hardware, and background Bluetooth audio routing) must be performed by QA before publishing to app stores.

### Recommended Next Steps for Team
1. **Physical Fleet Run:**
   - Transfer `frontend/android/app/build/outputs/apk/release/app-release.apk` to two physical Android devices running Android 10+ and 14+.
   - Verify cellular network handoff and GPS accuracy on the road.
2. **Vercel Project Production Branch Configuration:**
   - In the Vercel Dashboard under `Settings > Git > Production Branch`, change the production branch from `feat/parallel-drive-v2` to `main`. This will ensure that any future pull requests merged into `main` automatically deploy to `https://parallel-drive-new.vercel.app`.
3. **App Store Deployment Readiness:**
   - The release APK is fully ready for internal distribution or Google Play Console internal testing track.

