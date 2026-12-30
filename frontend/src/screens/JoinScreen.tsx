import React, { useState, useCallback, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  KeyboardAvoidingView,
  Platform,
  Linking,
} from 'react-native';
import Constants from 'expo-constants';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import { useKeyboardHeight } from '../utils/useKeyboardHeight';
import { usePrivacyConsent } from '../hooks/usePrivacyConsent';
import PrivacyDisclosureModal from '../components/PrivacyDisclosureModal';
import { authFetch } from '../services/supabaseClient';
import { transientFailureCopy } from '../services/requestRetry';
import { saveActiveSession } from '../services/sessionStorage';
import { useAppDispatch, useAppState, useSetupChannel } from '../context/AppContext';
import SessionCodeInput from '../components/SessionCodeInput';
import AppIcon from '../components/AppIcon';
import AppButton from '../components/AppButton';
import {
  GROUP_LOCATION_CONSENT_SHORT,
  isUpdateRequiredResponse,
  normalizeRosterEntries,
} from '../utils/participants';
import { clientCapabilityFields } from '../services/sessionGroup';

const JOIN_ACTION_LABEL = 'Join drive';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'Join'>;
  route: RouteProp<RootStackParamList, 'Join'>;
};

export default function JoinScreen({ navigation, route }: Props): React.ReactElement {
  const { colors, isDark, toggleTheme } = useTheme();
  const { isKeyboardVisible } = useKeyboardHeight();
  const { askConsent, acknowledge } = usePrivacyConsent();
  const appState = useAppState();
  const initialCode = (route.params?.initialCode || route.params?.code || '').trim().toUpperCase();
  const displayName = route.params?.displayName || appState.user?.displayName || 'Driver';
  const dispatch = useAppDispatch();
  const setupChannel = useSetupChannel();

  const initialClip = (route.params as any)?.initialClipboardCode ?? null;
  const [code, setCode] = useState(initialCode);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Group drive + old app: the backend refuses with UPDATE_REQUIRED
  // rather than silently sharing exact location with members this
  // build cannot show. Rendered as an update prompt, not an error.
  const [updateRequired, setUpdateRequired] = useState(false);
  const [clipboardCode, setClipboardCode] = useState<string | null>(initialClip);
  const isJoiningRef = useRef(false);

  // The clipboard is read ONLY on an explicit Paste tap (see
  // handlePasteTap) — silently reading it on every mount is a privacy
  // smell and triggers the OS paste notification. A code seeded by a
  // deep link (initialClip) is explicit user action and still works.

  // If a deep link delivered a code, prefill it (DO NOT auto-submit)
  useEffect(() => {
    const nextCode = (route.params?.initialCode || route.params?.code || '').trim().toUpperCase();
    if (nextCode && nextCode.length === 6 && nextCode !== code) {
      setCode(nextCode);
      setError(null);
    }
  }, [route.params?.initialCode, route.params?.code]);

  const handlePasteClipboard = useCallback(() => {
    if (clipboardCode) {
      setCode(clipboardCode);
      setClipboardCode(null);
      setError(null);
    }
  }, [clipboardCode]);

  // Explicit paste: read the clipboard now, fill the code if it holds
  // one, otherwise say so (instead of the old silent mount-time read).
  const handlePasteTap = useCallback(async () => {
    if (clipboardCode) {
      handlePasteClipboard();
      return;
    }
    try {
      const text = await Clipboard.getStringAsync();
      const clean = (text || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (clean.length === 6) {
        setCode(clean);
        setError(null);
      } else {
        setError('No drive code found in your clipboard. Copy the code first, then tap Paste.');
      }
    } catch {
      setError('Could not read your clipboard.');
    }
  }, [clipboardCode, handlePasteClipboard]);

  const handleJoin = useCallback(async () => {
    const cleanCode = code.trim().toUpperCase();
    if (cleanCode.length !== 6 || isJoiningRef.current) return;

    isJoiningRef.current = true;
    setLoading(true);
    setError(null);

    try {
      const response = await authFetch('/api/sessions/join', {
        timeoutMs: 12000,
        method: 'POST',
        body: JSON.stringify({
          displayName,
          code: cleanCode,
          ...clientCapabilityFields(),
        }),
      });

      const data = (await response.json().catch(() => ({}))) as {
        sessionId?: string;
        userId?: string;
        creatorId?: string;
        partnerName?: string;
        destinationName?: string | null;
        destinationLat?: number | null;
        destinationLng?: number | null;
        destinationVersion?: number;
        participants?: unknown;
        maxParticipants?: number;
        codeLocked?: boolean;
        joinsLocked?: boolean;
        hostId?: string;
        error?: string;
        code?: string;
      };

      if (!response.ok) {
        if (isUpdateRequiredResponse(data)) {
          setUpdateRequired(true);
          setLoading(false);
          isJoiningRef.current = false;
          return;
        }
        // The backend distinguishes WHY a join failed — surface the real
        // reason instead of blaming the code for everything (an expired
        // code, a full session, and joining your own session all used to
        // show "No drive with that code").
        switch (data.code) {
          case 'JOINS_LOCKED':
            setError('The host locked this drive, so no one else can join right now. Ask them to unlock it.');
            break;
          case 'SESSION_EXPIRED':
            setError('That drive code expired — codes are valid for 2 hours. Ask your partner to create a new drive and share the fresh code.');
            break;
          case 'SESSION_FULL':
            setError('That drive is full.');
            break;
          case 'CANNOT_JOIN_OWN_SESSION':
            setError("That's your own drive code — enter it on the other phone to join.");
            break;
          case 'SESSION_NOT_FOUND':
            setError('No drive with that code. Check the letters and try again.');
            break;
          default:
            setError(
              transientFailureCopy({ status: response.status, code: data.code }, JOIN_ACTION_LABEL) ??
                'No drive with that code. Check the letters and try again.'
            );
        }
        setLoading(false);
        isJoiningRef.current = false;
        return;
      }

      const myUserId = appState.user?.id ?? data.userId ?? '';

      dispatch({
        type: 'SET_USER',
        payload: { id: myUserId, displayName },
      });
      dispatch({
        type: 'SET_SESSION',
        payload: {
          id: data.sessionId ?? '',
          code: cleanCode,
          status: 'active',
          maxParticipants: data.maxParticipants,
          codeLocked: data.joinsLocked ?? data.codeLocked,
          hostId: data.hostId,
        },
      });
      const joinedEntries = normalizeRosterEntries(data.participants);
      if (joinedEntries.length > 0) {
        dispatch({
          type: 'SET_PARTICIPANTS',
          payload: {
            entries: joinedEntries,
            maxParticipants: data.maxParticipants,
          },
        });
      }

      // Persist active session context for process-death recovery
      await saveActiveSession({
        version: 1,
        sessionId: data.sessionId ?? '',
        role: 'partner',
        userId: myUserId,
        createdAt: new Date().toISOString(),
      });
      const firstOther = joinedEntries.find((e) => e.userId !== myUserId);
      dispatch({
        type: 'PARTNER_CONNECTED',
        payload: {
          id: firstOther?.userId ?? data.creatorId ?? '',
          displayName: firstOther?.displayName ?? data.partnerName ?? 'Driver',
        },
      });

      const channel = setupChannel(data.sessionId ?? '', myUserId);
      channel
        ?.send({
          type: 'broadcast',
          event: 'music_sync_request',
          payload: { userId: myUserId },
        })
        .catch(() => {});
      // Fast path for the creator: wake it NOW so it reconciles and
      // starts location tracking immediately. The creator's other
      // wake-ups are a postgres_changes UPDATE on sessions (which
      // never fires on databases where sessions is missing from the
      // realtime publication) and the 20s heartbeat — this broadcast
      // is what makes the common case instant, and the heartbeat
      // remains the backstop when even this is missed.
      channel
        ?.send({
          type: 'broadcast',
          event: 'partner_joined',
          payload: { sourceUserId: myUserId, userId: myUserId, userName: displayName },
        })
        .catch(() => {});

      // If the creator already set a destination, it is shared: apply it and go
      // straight into the drive. Previously the joiner was always forced through a
      // blank "Where to?" screen and could unknowingly overwrite the creator's
      // destination in the database.
      if (
        data.destinationName &&
        typeof data.destinationLat === 'number' &&
        typeof data.destinationLng === 'number'
      ) {
        dispatch({
          type: 'SET_MY_DESTINATION',
          payload: {
            destination: {
              name: data.destinationName,
              lat: data.destinationLat,
              lng: data.destinationLng,
            },
            version: data.destinationVersion,
            serverVersion: data.destinationVersion,
          },
        });
        navigation.reset({
          index: 0,
          routes: [{ name: 'ActiveDrive' }],
        });
        return;
      }

      navigation.navigate('Destination', {
        displayName,
        sessionId: data.sessionId ?? '',
        mode: 'join',
        partnerName: data.partnerName,
      });
    } catch (err: any) {
      setError(
        transientFailureCopy({ message: err?.message }, JOIN_ACTION_LABEL) ??
          'Connection error. Check your internet and try again.'
      );
    } finally {
      setLoading(false);
      isJoiningRef.current = false;
    }
  }, [code, displayName, dispatch, navigation, appState.user, setupChannel]);

  const isValidCode = code.trim().length === 6;

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: colors.background }]}
      edges={['top', 'bottom']}
    >
      <KeyboardAvoidingView
        style={styles.keyboardContainer}
        behavior="padding"
        // Off when closed: it kept a gap the size of the nav bar.
        enabled={isKeyboardVisible}
      >
        <View style={styles.content}>
          {/* Top Bar with Back Chevron & Theme Toggle */}
          <View style={styles.topBar}>
            <Pressable
              onPress={() => navigation.goBack()}
              style={({ pressed }) => [styles.backButton, { opacity: pressed ? 0.7 : 1 }]}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Back"
            >
              <AppIcon name="back" size={24} color={colors.textPrimary} />
            </Pressable>
            <View style={{ flex: 1 }} />
            <Pressable
              onPress={toggleTheme}
              style={({ pressed }) => [
                styles.themeToggleBtn,
                {
                  backgroundColor: isDark ? colors.surfaceContainer : colors.surface,
                  borderColor: colors.borderDefault,
                  opacity: pressed ? 0.75 : 1,
                },
              ]}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={`Switch to ${isDark ? 'light' : 'dark'} mode`}
            >
              <AppIcon
                name="theme"
                size={20}
                color={colors.textPrimary}
              />
            </Pressable>
          </View>

          {/* Main Content */}
          <View style={styles.main}>
            <Text style={[Typography.screenTitle, { color: colors.textPrimary, marginBottom: Spacing.xl }]}>
              {'Enter the\ndrive code'}
            </Text>

            {/* 6 Code Cells */}
            <SessionCodeInput
              value={code}
              onChange={(newVal) => {
                setCode(newVal);
                if (error) setError(null);
                if (updateRequired) setUpdateRequired(false);
              }}
              onComplete={handleJoin}
              isError={!!error}
            />

            {/* Clipboard Chip — explicit paste only (no silent reads) */}
            {code.length < 6 && (
              <Pressable
                onPress={handlePasteTap}
                style={({ pressed }) => [
                  styles.clipboardChip,
                  {
                    backgroundColor: isDark
                      ? 'rgba(77, 116, 255, 0.15)'
                      : 'rgba(27, 70, 245, 0.08)',
                    borderColor: isDark
                      ? 'rgba(77, 116, 255, 0.3)'
                      : 'rgba(27, 70, 245, 0.2)',
                    opacity: pressed ? 0.8 : 1,
                  },
                ]}
                accessibilityRole="button"
                accessibilityLabel={clipboardCode ? `Paste code ${clipboardCode}` : 'Paste code from clipboard'}
              >
                <AppIcon name="copy" size={16} color={colors.cobalt} style={{ marginRight: Spacing.xs }} />
                <Text style={[Typography.labelMd, { color: colors.cobalt, fontWeight: '600' }]}>
                  {clipboardCode ? `Paste ${clipboardCode}` : 'Paste code'}
                </Text>
              </Pressable>
            )}

            {/* Error Message */}
            {error && (
              <View style={styles.errorContainer}>
                <Text style={[Typography.bodySm, { color: colors.error, textAlign: 'center' }]}>
                  {error}
                </Text>
              </View>
            )}

            {/* Update-required prompt (group drive, old build) */}
            {updateRequired && (
              <View style={styles.errorContainer}>
                <Text
                  style={[
                    Typography.bodySm,
                    { color: colors.textPrimary, textAlign: 'center', marginBottom: Spacing.sm },
                  ]}
                >
                  This is a group drive. Update Parallel Drive to join — your
                  exact live location is shared with everyone in the drive,
                  and this version cannot show you the whole group.
                </Text>
                <AppButton
                  title="Update the app"
                  size="md"
                  variant="primary"
                  onPress={() => {
                    const pkg = Constants.expoConfig?.android?.package;
                    const url = pkg
                      ? `https://play.google.com/store/apps/details?id=${pkg}`
                      : 'https://play.google.com/store';
                    Linking.openURL(url).catch(() => {});
                  }}
                  accessibilityLabel="Update Parallel Drive"
                />
              </View>
            )}

            <Text
              style={[
                Typography.bodySm,
                {
                  color: colors.textSecondary,
                  textAlign: 'center',
                  marginTop: Spacing.lg,
                },
              ]}
            >
              {GROUP_LOCATION_CONSENT_SHORT}
            </Text>
          </View>

          {/* Bottom Action: Join Drive */}
          <View style={styles.bottomArea}>
            <AppButton
              title="Join drive"
              size="lg"
              variant="primary"
              fullWidth
              disabled={!isValidCode || loading}
              loading={loading}
              onPress={handleJoin}
              accessibilityLabel="Join drive"
            />
          </View>
        </View>
      </KeyboardAvoidingView>
      <PrivacyDisclosureModal visible={askConsent} onAcknowledge={acknowledge} />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  keyboardContainer: {
    flex: 1,
  },
  content: {
    flex: 1,
    paddingHorizontal: 26,
    justifyContent: 'space-between',
    paddingTop: Spacing.md,
    paddingBottom: Spacing.lg,
  },
  topBar: {
    height: 48,
    flexDirection: 'row',
    alignItems: 'center',
  },
  themeToggleBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: -Spacing.xs,
  },
  main: {
    flex: 1,
    justifyContent: 'center',
    paddingBottom: 60,
  },
  clipboardChip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.pill,
    borderWidth: 1,
    marginTop: Spacing.xl,
  },
  errorContainer: {
    marginTop: Spacing.md,
    alignItems: 'center',
  },
  bottomArea: {
    paddingBottom: Spacing.sm,
  },
});
