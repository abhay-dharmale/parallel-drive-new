import React, { useEffect } from 'react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { LogBox } from 'react-native';
import * as SplashScreen from 'expo-splash-screen';

LogBox.ignoreAllLogs(true);

import { ThemeProvider, useTheme } from './src/utils/theme';
import { AppProvider } from './src/context/AppContext';
import RootNavigator from './src/navigation/RootNavigator';
import ErrorBoundary from './src/components/ErrorBoundary';

import { NotificationProvider } from './src/context/NotificationContext';
import NotificationHost from './src/components/NotificationHost';
import { initPurchases } from './src/services/purchaseService';

function ThemedApp(): React.ReactElement {
  const { colors, isDark } = useTheme();
  return (
    <>
      <StatusBar style={isDark ? 'light' : 'dark'} backgroundColor={colors.background} />
      <RootNavigator />
      <NotificationHost />
    </>
  );
}

// Force splash screen to hide as soon as the root app component mounts
SplashScreen.hideAsync().catch(() => {});

// Initialize MapLibre globally with null access token to prevent Android JNI crash
try {
  const MapLibre = require('@maplibre/maplibre-react-native');
  if (typeof MapLibre?.setAccessToken === 'function') {
    MapLibre.setAccessToken(null);
  }
  if (typeof MapLibre?.default?.setAccessToken === 'function') {
    MapLibre.default.setAccessToken(null);
  }
  if (typeof MapLibre?.setConnected === 'function') {
    MapLibre.setConnected(true);
  }
} catch {
  // Non-fatal if native MapLibre module is unavailable
}

export default function App(): React.ReactElement {
  useEffect(() => {
    SplashScreen.hideAsync().catch(() => {});
    const t = setTimeout(() => {
      SplashScreen.hideAsync().catch(() => {});
    }, 100);
    // RevenueCat was never initialised anywhere: with real keys,
    // isProUser() would skip its live entitlement check and read only the
    // cached flag (default false), paywalling even paying Pro users out
    // of Spotify/YouTube permanently.
    initPurchases().catch(() => {});
    return () => clearTimeout(t);
  }, []);

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <ErrorBoundary>
          <ThemeProvider>
            <NotificationProvider>
              <AppProvider>
                <ThemedApp />
              </AppProvider>
            </NotificationProvider>
          </ThemeProvider>
        </ErrorBoundary>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}
