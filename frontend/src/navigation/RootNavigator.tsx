import React, { useEffect, useRef } from 'react';
import { Linking } from 'react-native';
import {
  NavigationContainer,
  createNavigationContainerRef,
} from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';

import HomeScreen from '../screens/HomeScreen';
import SetupScreen from '../screens/SetupScreen';
import JoinScreen from '../screens/JoinScreen';
import DestinationScreen from '../screens/DestinationScreen';
import ActiveDriveScreen from '../screens/ActiveDriveScreen';
import MusicSearchScreen from '../screens/MusicSearchScreen';

import { useTheme } from '../utils/theme';
import LoadingScreen from '../components/LoadingScreen';
import { useAppState } from '../context/AppContext';
import { useNotification } from '../context/NotificationContext';

export type RootStackParamList = {
  Home: undefined;
  Setup: { mode: 'start' | 'join' };
  Join: { displayName?: string; initialCode?: string; code?: string };
  Destination: { displayName: string; sessionId: string; mode: 'start' | 'join'; partnerName?: string };
  ActiveDrive: undefined;
  MusicSearch: undefined;
};

export const navigationRef = createNavigationContainerRef<RootStackParamList>();
const Stack = createNativeStackNavigator<RootStackParamList>();

// ─── Deep Link URL Parser & Unified Listener ─────────────────────────────────
// Supports query format: paralleldrive://join?code=ABC123
// Supports path format:  paralleldrive://join/ABC123
export function extractSessionCodeFromUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    // 1. Check query param: ?code=ABC123
    const queryIdx = url.indexOf('?');
    if (queryIdx !== -1) {
      const queryString = url.slice(queryIdx + 1);
      const params = new URLSearchParams(queryString);
      const code = params.get('code');
      if (code && code.trim().length === 6) {
        return code.trim().toUpperCase();
      }
    }

    // 2. Check path format: paralleldrive://join/ABC123
    const cleanUrl = url.replace(/^[a-zA-Z0-9]+:\/\//, '');
    const segments = cleanUrl.split('/');
    if (segments.length >= 2 && segments[0] === 'join') {
      const candidate = segments[1].split('?')[0].trim().toUpperCase();
      if (candidate.length === 6) {
        return candidate;
      }
    }
  } catch (err) {
    console.warn('[RootNavigator] URL parsing error:', err);
  }
  return null;
}

export default function RootNavigator(): React.ReactElement {
  const { authReady, user, session } = useAppState();
  const { notify } = useNotification();
  const { colors } = useTheme();
  const lastProcessedUrlRef = useRef<string | null>(null);

  // Handle incoming deep link URLs (cold start and warm/background state)
  useEffect(() => {
    if (!authReady || !user) return;

    const handleIncomingUrl = (url: string | null) => {
      if (!url || url === lastProcessedUrlRef.current) return;
      lastProcessedUrlRef.current = url;

      const code = extractSessionCodeFromUrl(url);
      if (!code) return;

      // Active session guard: do not overwrite active session
      if (session?.status === 'active') {
        notify({
          id: `link-active-conflict-${Date.now()}`,
          type: 'session',
          priority: 'high',
          title: 'Active Drive in Progress',
          message: `Received invite for drive ${code}, but you already have an active drive. End current drive to join a new one.`,
          duration: 6000,
        });
        return;
      }

      // Navigate to Join screen with prefilled code (with container-ready retry)
      const navigateToJoin = () => {
        if (navigationRef.isReady()) {
          navigationRef.navigate('Join', {
            initialCode: code,
            code: code,
            displayName: user.displayName || 'Driver',
          });
        } else {
          setTimeout(() => {
            if (navigationRef.isReady()) {
              navigationRef.navigate('Join', {
                initialCode: code,
                code: code,
                displayName: user.displayName || 'Driver',
              });
            }
          }, 300);
        }
      };

      navigateToJoin();
    };

    // Cold start
    Linking.getInitialURL().then(handleIncomingUrl).catch(() => {});

    // Warm start / Foreground listener
    const subscription = Linking.addEventListener('url', ({ url }) => {
      handleIncomingUrl(url);
    });

    return () => {
      subscription.remove();
    };
  }, [authReady, user, session?.status, notify]);

  if (!authReady) return <LoadingScreen message="Connecting securely…" />;
  if (!user) return <LoadingScreen message="Connection unavailable — retrying…" />;

  return (
    <NavigationContainer ref={navigationRef}>
      <Stack.Navigator
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.background },
          animation: 'slide_from_right',
        }}
      >
        {/* Always start at Home — session state drives progression */}
        <Stack.Screen name="Home" component={HomeScreen} />
        <Stack.Screen name="Setup" component={SetupScreen} />
        <Stack.Screen name="Join" component={JoinScreen} />
        <Stack.Screen name="Destination" component={DestinationScreen} />
        <Stack.Screen name="ActiveDrive" component={ActiveDriveScreen} />
        <Stack.Screen
          name="MusicSearch"
          component={MusicSearchScreen}
          options={{
            presentation: 'modal',
            animation: 'slide_from_bottom',
          }}
        />
      </Stack.Navigator>
    </NavigationContainer>
  );
}
