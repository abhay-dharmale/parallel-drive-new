import React, { useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Linking } from 'react-native';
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
// R2-6: the dev Preview/VisualReview screen (fixture screens with
// live side effects) must not ship in production. It is required
// only in __DEV__ so Metro drops it — and its fixtures — from
// release bundles entirely, and it is absent from linking below.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const VisualReviewScreen = __DEV__
  ? require('../screens/VisualReviewScreen').default
  : null;

import { useTheme } from '../utils/theme';
import { inviteLinkAction } from '../utils/inviteLink';
import LoadingScreen from '../components/LoadingScreen';
import {
  useAppState,
  useAppDispatch,
  useRetrySessionRecovery,
} from '../context/AppContext';
import { useNotification } from '../context/NotificationContext';
import { clearActiveSession } from '../services/sessionStorage';
import { refreshServerProEntitlement } from '../services/purchaseService';
import * as locationService from '../services/locationService';
import {
  registerOpenDriveHandler,
  replayPendingOpenDrive,
  requestOpenDrive,
  responseOpensDrive,
} from '../services/driveNotificationService';
import * as Notifications from 'expo-notifications';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';

export type RootStackParamList = {
  Home: undefined;
  Setup: { mode: 'start' | 'join' };
  Join: { displayName?: string; initialCode?: string; code?: string };
  Destination: { displayName: string; sessionId: string; mode: 'start' | 'join'; partnerName?: string };
  ActiveDrive: undefined;
  VisualReview?: { screenId?: string; screen?: string; themeMode?: 'light' | 'dark' };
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
      // Same shape check as the path form below: a crafted link must
      // not prefill the Join screen / notification with arbitrary text.
      const candidate = code ? code.trim().toUpperCase() : '';
      if (/^[A-Z0-9]{6}$/.test(candidate)) {
        return candidate;
      }
    }

    // 2. Check path format: paralleldrive://join/ABC123 or https://parallel-drive-new.vercel.app/join/ABC123
    const cleanUrl = url.replace(/^[a-zA-Z0-9]+:\/\//, '');
    const pathPart = cleanUrl.includes('?') ? cleanUrl.split('?')[0] : cleanUrl;
    const segments = pathPart.split('/').filter(Boolean);
    const joinIdx = segments.findIndex((s) => s.toLowerCase() === 'join');
    if (joinIdx !== -1 && segments.length > joinIdx + 1) {
      const candidate = segments[joinIdx + 1].trim().toUpperCase();
      if (candidate.length === 6 && /^[A-Z0-9]{6}$/.test(candidate)) {
        return candidate;
      }
    }
  } catch (err) {
    console.warn('[RootNavigator] URL parsing error:', err);
  }
  return null;
}

export default function RootNavigator(): React.ReactElement {
  const { authReady, user, session, sessionRecoveryReady, recoveryTargetLive, recoveryError } =
    useAppState();
  const dispatch = useAppDispatch();
  const retryRecovery = useRetrySessionRecovery();
  const { notify } = useNotification();
  const { colors, isDark } = useTheme();
  const recoveryNavDoneRef = useRef(false);

  // ─── Restore gate ─────────────────────────────────────────────────
  // When a stored session exists for this user, session recovery sets
  // recoveryTargetLive before its backend round-trip. Holding first
  // paint on the reconnecting screen for just that window removes the
  // resume flash (logo → Home/start-drive → drive) a returning driver
  // used to see on every reopen. The gate can never strand the user:
  // a 6s safety valve falls back to the previous behaviour (mount at
  // Home; the recoveryNavDone effect below routes in when ready), and
  // with no stored session the gate never engages at all.
  const restoreGateActive = authReady && recoveryTargetLive && !sessionRecoveryReady;
  const [restoreGateExpired, setRestoreGateExpired] = useState(false);
  const restoreGateEngagedAtRef = useRef<number | null>(null);
  useEffect(() => {
    if (!restoreGateActive) {
      restoreGateEngagedAtRef.current = null;
      setRestoreGateExpired(false);
      return;
    }
    if (restoreGateEngagedAtRef.current !== null) return;
    restoreGateEngagedAtRef.current = Date.now();
    const timer = setTimeout(() => setRestoreGateExpired(true), 6000);
    return () => clearTimeout(timer);
  }, [restoreGateActive]);

  // Background session recovery (see the auth gate below): when it
  // completes after the navigator already mounted at Home and finds a
  // live session, reset the stack cleanly onto ActiveDrive (no Home under it).
  useEffect(() => {
    if (!session) {
      recoveryNavDoneRef.current = false;
      return;
    }
    if (!sessionRecoveryReady || recoveryNavDoneRef.current) return;
    if (session.status !== 'active' && session.status !== 'waiting') return;

    const tryResetToDrive = (): boolean => {
      if (!navigationRef.isReady()) return false;
      recoveryNavDoneRef.current = true;
      const current = navigationRef.getCurrentRoute()?.name;
      if (current !== 'ActiveDrive') {
        navigationRef.reset({
          index: 0,
          routes: [{ name: 'ActiveDrive' }],
        });
      }
      return true;
    };

    if (!tryResetToDrive()) {
      const interval = setInterval(() => {
        if (tryResetToDrive()) clearInterval(interval);
      }, 100);
      return () => clearInterval(interval);
    }
  }, [sessionRecoveryReady, session]);

  // Tap-to-drive for system notifications (sticky drive surface +
  // interruption alerts): land on ActiveDrive when a drive is
  // live. Session truth is read through a ref so the registered
  // handler never goes stale. Cold start: a tap that launched the
  // app is replayed from getLastNotificationResponseAsync once
  // session recovery has settled (the recovery reset above usually
  // lands on ActiveDrive anyway; this covers the already-recovered
  // stack-left-elsewhere case).
  const sessionRef = useRef(session);
  sessionRef.current = session;
  useEffect(() => {
    const openDrive = (): boolean => {
      const live = sessionRef.current;
      if (!live || (live.status !== 'active' && live.status !== 'waiting')) return false;
      if (!navigationRef.isReady()) return false;
      if (navigationRef.getCurrentRoute()?.name !== 'ActiveDrive') {
        navigationRef.navigate('ActiveDrive');
      }
      return true;
    };
    registerOpenDriveHandler(openDrive);
    let cancelled = false;
    Notifications.getLastNotificationResponseAsync()
      .then((response) => {
        if (cancelled || !responseOpensDrive(response)) return;
        // Used once: a later mount must not act on the same tap.
        Notifications.clearLastNotificationResponse();
        requestOpenDrive();
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      registerOpenDriveHandler(null);
    };
  }, []);

  // A tap that came before the drive was restored.
  const driveLive = session?.status === 'active' || session?.status === 'waiting';
  useEffect(() => {
    if (sessionRecoveryReady) replayPendingOpenDrive();
  }, [sessionRecoveryReady, driveLive]);

  // Links are kept until the navigator is on screen, so one that
  // arrives while signing in or restoring a drive is not lost.
  const [incomingUrl, setIncomingUrl] = useState<string | null>(null);
  useEffect(() => {
    Linking.getInitialURL()
      .then((url) => {
        if (url) setIncomingUrl(url);
      })
      .catch(() => {});
    const subscription = Linking.addEventListener('url', ({ url }) => {
      setIncomingUrl(url);
    });
    return () => subscription.remove();
  }, []);

  const navigatorShown =
    authReady && !!user && !recoveryError && (!restoreGateActive || restoreGateExpired);
  useEffect(() => {
    if (!incomingUrl || !navigatorShown) return;
    setIncomingUrl(null);

    const handleIncomingUrl = (url: string) => {
      // Razorpay checkout return: no navigation, no client unlock —
      // just re-check the server entitlement (webhook is authority).
      if (url.startsWith('paralleldrive://payment-return')) {
        void refreshServerProEntitlement();
        return;
      }

      const code = extractSessionCodeFromUrl(url);
      if (__DEV__ && url.includes('preview')) {
        let screenId: string | undefined;
        let themeMode: 'light' | 'dark' | undefined;
        const queryIdx = url.indexOf('?');
        if (queryIdx !== -1) {
          const params = new URLSearchParams(url.slice(queryIdx + 1));
          screenId = params.get('screen') || params.get('screenId') || undefined;
          const t = params.get('theme') || params.get('themeMode');
          if (t === 'light' || t === 'dark') themeMode = t as any;
        }
        const navigateToReview = () => {
          if (navigationRef.isReady()) {
            navigationRef.navigate('VisualReview', { screenId, themeMode });
          } else {
            setTimeout(() => {
              if (navigationRef.isReady()) {
                navigationRef.navigate('VisualReview', { screenId, themeMode });
              }
            }, 300);
          }
        };
        navigateToReview();
        return;
      }
      if (!code) return;

      const action = inviteLinkAction(code, session);
      if (action !== 'join') {
        requestOpenDrive();
        if (action === 'busy') {
          notify({
            id: `link-active-conflict-${Date.now()}`,
            type: 'session',
            priority: 'high',
            title: 'You are already in a drive',
            message: `To join drive ${code}, end or leave this one first, then tap the link again.`,
            duration: 6000,
          });
        }
        return;
      }

      // Navigate to Join screen with prefilled code (with container-ready retry)
      const navigateToJoin = () => {
        if (navigationRef.isReady()) {
          navigationRef.navigate('Join', {
            initialCode: code,
            code: code,
            displayName: user?.displayName || 'Driver',
          });
        } else {
          setTimeout(() => {
            if (navigationRef.isReady()) {
              navigationRef.navigate('Join', {
                initialCode: code,
                code: code,
                displayName: user?.displayName || 'Driver',
              });
            }
          }, 300);
        }
      };

      navigateToJoin();
    };

    handleIncomingUrl(incomingUrl);
  }, [incomingUrl, navigatorShown, user, session, notify]);

  // First paint is gated on AUTH ONLY — with one narrow exception:
  // the restore gate below. Session recovery (a backend round-trip
  // whenever a stored session exists) used to block the whole app
  // behind this loading screen; it now completes in the background
  // and the effect below routes into the drive when it finds a live
  // one.
  if (!authReady) {
    return <LoadingScreen message="Connecting securely…" />;
  }

  if (recoveryError) {
    return (
      <View
        style={[
          styles.errorContainer,
          { backgroundColor: isDark ? colors.surfaceContainerLowest : colors.background },
        ]}
      >
        <Text style={[styles.errorTitle, { color: colors.onSurface }]}>Connection Error</Text>
        <Text style={[styles.errorMessage, { color: colors.onSurfaceVariant }]}>
          {recoveryError}
        </Text>
        <TouchableOpacity
          style={[styles.actionButton, { backgroundColor: colors.cobaltFill }]}
          onPress={() => {
            retryRecovery().catch(console.warn);
          }}
          accessibilityRole="button"
          accessibilityLabel="Retry connection to active drive"
          activeOpacity={0.8}
        >
          <Text style={[styles.actionButtonText, { color: colors.onPrimary }]}>
            Retry Connection
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.secondaryButton, { borderColor: colors.outline }]}
          onPress={async () => {
            // Leaving from the recovery-error screen must also stop
            // background location sharing (audit F3).
            await locationService.stopLocationTracking();
            await clearActiveSession();
            dispatch({ type: 'CLEAR_SESSION' });
            dispatch({ type: 'CLEAR_RECOVERY_ERROR' });
          }}
          accessibilityRole="button"
          accessibilityLabel="Leave active drive and return home"
          activeOpacity={0.8}
        >
          <Text style={[styles.secondaryButtonText, { color: colors.primary }]}>
            Leave Drive
          </Text>
        </TouchableOpacity>
      </View>
    );
  }

  // Restore gate: a live recovery target exists and recovery hasn't
  // settled — keep the branded loading screen up instead of mounting
  // the navigator at Home, so a returning driver never sees the
  // start-drive screen flash before landing back in their drive.
  // (The recoveryError screen above still pre-empts: a failed restore
  // settles recovery and shows its own screen.)
  if (restoreGateActive && !restoreGateExpired) {
    return <LoadingScreen message="Reconnecting to your drive…" />;
  }

  if (!user) return <LoadingScreen message="Connection unavailable — retrying…" />;

  const initialRoute =
    session?.status === 'active' || session?.status === 'waiting'
      ? 'ActiveDrive'
      : 'Home';

  // No `linking` prop: links go through the handler above, which can
  // open only the join form. The library's own linking also opened
  // Join over a running drive, past the "already in a drive" guard.
  return (
    <NavigationContainer ref={navigationRef}>
      <Stack.Navigator
        initialRouteName={initialRoute}
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.background },
          animation: 'slide_from_right',
        }}
      >
        {/* Session state drives whether user starts directly in ActiveDrive or Home */}
        <Stack.Screen name="Home" component={HomeScreen} />
        <Stack.Screen name="Setup" component={SetupScreen} />
        <Stack.Screen name="Join" component={JoinScreen} />
        <Stack.Screen name="Destination" component={DestinationScreen} />
        <Stack.Screen
          name="ActiveDrive"
          component={ActiveDriveScreen}
          options={{ gestureEnabled: false }}
        />
        {__DEV__ && VisualReviewScreen ? (
          <Stack.Screen name="VisualReview" component={VisualReviewScreen} />
        ) : null}
      </Stack.Navigator>
    </NavigationContainer>
  );
}

const styles = StyleSheet.create({
  errorContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: Spacing.xl,
  },
  errorTitle: {
    ...Typography.titleLg,
    fontWeight: '700',
    marginBottom: Spacing.sm,
    textAlign: 'center',
  },
  errorMessage: {
    ...Typography.bodyMd,
    textAlign: 'center',
    marginBottom: Spacing.xl,
    lineHeight: 22,
  },
  actionButton: {
    width: '100%',
    paddingVertical: Spacing.md,
    borderRadius: BorderRadius.full,
    alignItems: 'center',
    marginBottom: Spacing.md,
  },
  actionButtonText: {
    ...Typography.labelLg,
    fontWeight: '600',
  },
  secondaryButton: {
    width: '100%',
    paddingVertical: Spacing.md,
    borderRadius: BorderRadius.full,
    borderWidth: 1,
    alignItems: 'center',
  },
  secondaryButtonText: {
    ...Typography.labelLg,
    fontWeight: '600',
  },
});
