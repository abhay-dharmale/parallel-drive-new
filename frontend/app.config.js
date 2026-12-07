// app.config.js — Expo configuration
// Uses CommonJS (module.exports) because Expo reads this before any transpilation.
// dotenv is loaded by Expo CLI automatically for EXPO_PUBLIC_ prefixed vars.

/** @type {import('expo/config').ExpoConfig} */
module.exports = {
  name: 'Parallel Drive',
  slug: 'parallel-drive',
  version: '1.0.20',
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
    versionCode: 43,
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
      },
    ],
    [
      'expo-audio',
      {
        microphonePermission: false,
      },
    ],
  ],
  extra: {
    eas: {
      projectId: '6770a732-bdd0-491c-bb6b-3e5cb00296f2',
    },
  },
};
