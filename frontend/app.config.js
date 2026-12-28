// Production builds must carry a real RevenueCat key for the
// platform being built (audit F6): without it Pro fails closed for
// every install, so fail the build loudly instead of shipping a
// silently-locked app. Per-platform so an Android-only release is
// not blocked by a missing Apple key (and vice versa). EAS sets
// EAS_BUILD_PLATFORM during builds; if the platform is unknown in a
// production profile, require both keys (fail closed). Local config
// evaluation does not set EAS_BUILD_PROFILE=production, so it is
// unaffected.
if (process.env.EAS_BUILD_PROFILE === 'production') {
  // Test-phase Pro unlock must never ship: a production build with
  // EXPO_PUBLIC_PRO_TEST_UNLOCK=true would give every install Pro
  // for free, so refuse to build. Preview/development/local builds
  // may set it for testing before Play Store products exist.
  if (process.env.EXPO_PUBLIC_PRO_TEST_UNLOCK === 'true') {
    throw new Error(
      'Production build must not set EXPO_PUBLIC_PRO_TEST_UNLOCK (test-only Pro bypass) — remove it from the production EAS environment'
    );
  }
  const platform = process.env.EAS_BUILD_PLATFORM;
  const required =
    platform === 'android'
      ? ['EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY']
      : platform === 'ios'
        ? ['EXPO_PUBLIC_REVENUECAT_APPLE_KEY']
        : [
            'EXPO_PUBLIC_REVENUECAT_APPLE_KEY',
            'EXPO_PUBLIC_REVENUECAT_GOOGLE_KEY',
          ];
  const missing = required.filter(
    (name) =>
      // Real public keys start goog_ / appl_; example values do not.
      !(process.env[name] || '').startsWith(name.includes('APPLE') ? 'appl_' : 'goog_') ||
      process.env[name].includes('demo')
  );
  if (missing.length > 0) {
    throw new Error(
      `Production build missing RevenueCat keys: ${missing.join(', ')} (set them in EAS env)`
    );
  }
}

// app.config.js — Expo configuration
// Uses CommonJS (module.exports) because Expo reads this before any transpilation.
// dotenv is loaded by Expo CLI automatically for EXPO_PUBLIC_ prefixed vars.

/** @type {import('expo/config').ExpoConfig} */
module.exports = {
  name: 'Parallel Drive',
  slug: 'parallel-drive',
  version: '1.0.39',
  orientation: 'portrait',
  scheme: 'paralleldrive',
  userInterfaceStyle: 'light',
  icon: './assets/icon.png',
  splash: {
    image: './assets/splash-icon.png',
    backgroundColor: '#FAF8FF',
    resizeMode: 'contain',
  },
  ios: {
    supportsTablet: false,
    bundleIdentifier: 'com.abhaydharmale.paralleldrive',
    associatedDomains: ['applinks:parallel-drive-new.vercel.app'],
    infoPlist: {
      NSLocationWhenInUseUsageDescription:
        'Parallel Drive uses your location to show your partner how far apart you are, without revealing exact coordinates.',
      NSLocationAlwaysAndWhenInUseUsageDescription:
        'Parallel Drive uses your location in the background to keep proximity data updated while you drive.',
      UIBackgroundModes: ['audio', 'location'],
    },
  },
  android: {
    versionCode: 62,
    adaptiveIcon: {
      foregroundImage: './assets/adaptive-icon.png',
      backgroundColor: '#FAF8FF',
    },
    package: 'com.abhaydharmale.paralleldrive',
    googleServicesFile: process.env.GOOGLE_SERVICES_JSON ?? './google-services.json',
    intentFilters: [
      {
        action: 'VIEW',
        autoVerify: true,
        data: [
          {
            scheme: 'https',
            host: 'parallel-drive-new.vercel.app',
            pathPrefix: '/join',
          },
        ],
        category: ['BROWSABLE', 'DEFAULT'],
      },
    ],
    permissions: [
      'ACCESS_FINE_LOCATION',
      'ACCESS_COARSE_LOCATION',
      'ACCESS_BACKGROUND_LOCATION',
      'FOREGROUND_SERVICE',
      // Android 14+: a location-type foreground service (what keeps
      // location sharing — and the app process, hence music — alive
      // while the app is minimised during a drive) may only start
      // when this typed permission is declared.
      'FOREGROUND_SERVICE_LOCATION',
      'POST_NOTIFICATIONS',
      // Lets the app ask (once, at drive start) to be exempt from
      // battery optimisation. Aggressive OEM builds (Vivo especially)
      // kill the process — and the YouTube WebView with it — in the
      // background despite the location foreground service; the
      // exemption is the user-consented fix. The permission only
      // allows ASKING via the system settings intent; the user
      // decides. See services/batteryExemption.ts.
      'REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
    ],
    // Permissions library manifests inject but the app never uses
    // (audit Low — verified: no microphone, overlay, or external
    // storage API anywhere in src). Blocked so a prebuild cannot
    // reintroduce them; the tracked AndroidManifest removes them
    // for direct Gradle builds too.
    blockedPermissions: [
      'android.permission.RECORD_AUDIO',
      'android.permission.SYSTEM_ALERT_WINDOW',
      'android.permission.READ_EXTERNAL_STORAGE',
      'android.permission.WRITE_EXTERNAL_STORAGE',
    ],
  },
  plugins: [
    'expo-image',
    'expo-secure-store',
    'expo-web-browser',
    '@maplibre/maplibre-react-native',
    [
      'expo-location',
      {
        locationAlwaysAndWhenInUsePermission:
          'Allow Parallel Drive to access your location to calculate distance from your driving partner.',
        // Background location: a drive must keep sharing while the
        // app is minimised or the phone is locked. The Android
        // foreground service also keeps the process alive, which is
        // what lets music keep playing in the background.
        isAndroidBackgroundLocationEnabled: true,
        isAndroidForegroundServiceEnabled: true,
        isIosBackgroundLocationEnabled: true,
      },
    ],
    [
      'expo-audio',
      {
        microphonePermission: false,
      },
    ],
    // Drive session notification: the persistent "drive running"
    // surface with music transport controls (Previous / Play-Pause /
    // Next) shown while a drive is active. No sounds are bundled —
    // it is a control surface, never an alert. See
    // services/driveNotificationService.ts.
    'expo-notifications',
  ],
  extra: {
    eas: {
      projectId: '6770a732-bdd0-491c-bb6b-3e5cb00296f2',
    },
  },
};
