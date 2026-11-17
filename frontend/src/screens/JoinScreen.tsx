import React, { useState, useCallback, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import { authFetch } from '../services/supabaseClient';
import { saveActiveSession } from '../services/sessionStorage';
import { useAppDispatch, useAppState, useSetupChannel } from '../context/AppContext';
import SessionCodeInput from '../components/SessionCodeInput';
import AppIcon from '../components/AppIcon';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'Join'>;
  route: RouteProp<RootStackParamList, 'Join'>;
};

export default function JoinScreen({ navigation, route }: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const appState = useAppState();
  const initialCode = (route.params?.initialCode || route.params?.code || '').trim().toUpperCase();
  const displayName = route.params?.displayName || appState.user?.displayName || 'Driver';
  const dispatch = useAppDispatch();
  const setupChannel = useSetupChannel();

  const initialClip = (route.params as any)?.initialClipboardCode ?? null;
  const [code, setCode] = useState(initialCode);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [clipboardCode, setClipboardCode] = useState<string | null>(initialClip);
  const isJoiningRef = useRef(false);

  // Check clipboard on mount if not explicitly seeded
  useEffect(() => {
    if (initialClip) return;
    (async () => {
      try {
        const text = await Clipboard.getStringAsync();
        const clean = text.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (clean.length === 6 && clean !== initialCode) {
          setClipboardCode(clean);
        }
      } catch {}
    })();
  }, [initialCode, initialClip]);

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

  const handleJoin = useCallback(async () => {
    const cleanCode = code.trim().toUpperCase();
    if (cleanCode.length !== 6 || isJoiningRef.current) return;

    isJoiningRef.current = true;
    setLoading(true);
    setError(null);

    try {
      const response = await authFetch('/api/sessions/join', {
        method: 'POST',
        body: JSON.stringify({ displayName, code: cleanCode }),
      });

      const data = (await response.json()) as {
        sessionId?: string;
        userId?: string;
        creatorId?: string;
        partnerName?: string;
        error?: string;
      };

      if (!response.ok) {
        setError('No drive with that code. Check the letters and try again.');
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
        payload: { id: data.sessionId ?? '', code: cleanCode, status: 'active' },
      });

      // Persist active session context for process-death recovery
      await saveActiveSession({
        version: 1,
        sessionId: data.sessionId ?? '',
        role: 'partner',
        userId: myUserId,
        createdAt: new Date().toISOString(),
      });
      dispatch({
        type: 'PARTNER_CONNECTED',
        payload: { id: data.creatorId ?? '', displayName: data.partnerName ?? 'Driver' },
      });

      const channel = setupChannel(data.sessionId ?? '', myUserId);
      channel
        ?.send({
          type: 'broadcast',
          event: 'music_sync_request',
          payload: { userId: myUserId },
        })
        .catch(() => {});

      navigation.navigate('Destination', {
        displayName,
        sessionId: data.sessionId ?? '',
        mode: 'join',
        partnerName: data.partnerName,
      });
    } catch {
      setError('Connection error. Check your internet and try again.');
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
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={styles.content}>
          {/* Top Bar with Back Chevron */}
          <View style={styles.topBar}>
            <TouchableOpacity
              onPress={() => navigation.goBack()}
              style={styles.backButton}
              hitSlop={{ top: 12, left: 12, right: 12, bottom: 12 }}
              accessibilityRole="button"
              accessibilityLabel="Back"
            >
              <AppIcon name="back" size={24} color={colors.onBackground} />
            </TouchableOpacity>
          </View>

          {/* Main Content */}
          <View style={styles.main}>
            <Text style={[styles.heading, { color: colors.onBackground }]}>
              {'Enter the\ndrive code'}
            </Text>

            {/* 6 Code Cells */}
            <SessionCodeInput
              value={code}
              onChange={(newVal) => {
                setCode(newVal);
                if (error) setError(null);
              }}
              onComplete={handleJoin}
              isError={!!error}
            />

            {/* Clipboard Chip (Paste KE8VFN) */}
            {clipboardCode && code !== clipboardCode && (
              <TouchableOpacity
                onPress={handlePasteClipboard}
                activeOpacity={0.8}
                style={[
                  styles.clipboardChip,
                  {
                    backgroundColor: isDark
                      ? 'rgba(77, 116, 255, 0.15)'
                      : 'rgba(27, 70, 245, 0.08)',
                    borderColor: isDark
                      ? 'rgba(77, 116, 255, 0.3)'
                      : 'rgba(27, 70, 245, 0.2)',
                  },
                ]}
                accessibilityRole="button"
                accessibilityLabel={`Paste code ${clipboardCode}`}
              >
                <AppIcon name="copy" size={16} color={colors.cobalt} style={{ marginRight: 6 }} />
                <Text style={[styles.clipboardText, { color: colors.cobalt }]}>
                  Paste {clipboardCode}
                </Text>
              </TouchableOpacity>
            )}

            {/* Error Message */}
            {error && (
              <View style={styles.errorContainer}>
                <Text style={[styles.errorText, { color: colors.error }]}>
                  {error}
                </Text>
              </View>
            )}
          </View>

          {/* Bottom Action: Join Drive */}
          <View style={styles.bottomArea}>
            <TouchableOpacity
              onPress={handleJoin}
              disabled={!isValidCode || loading}
              activeOpacity={0.88}
              style={[
                styles.primaryButton,
                {
                  backgroundColor: isValidCode
                    ? colors.cobalt
                    : isDark
                    ? colors.surfaceContainerHigh
                    : 'rgba(27, 70, 245, 0.25)',
                  shadowColor: colors.cobalt,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel="Join drive"
            >
              {loading ? (
                <ActivityIndicator color="#FFFFFF" size="small" />
              ) : (
                <Text
                  style={[
                    styles.primaryButtonText,
                    {
                      color: isValidCode
                        ? '#FFFFFF'
                        : isDark
                        ? colors.outline
                        : '#A0AEC0',
                    },
                  ]}
                >
                  Join drive
                </Text>
              )}
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoidingView>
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
    justifyContent: 'center',
  },
  backButton: {
    width: 44,
    height: 44,
    justifyContent: 'center',
  },
  backChevron: {
    fontSize: 34,
    fontWeight: '300',
    lineHeight: 36,
  },
  main: {
    flex: 1,
    justifyContent: 'center',
    paddingBottom: 40,
  },
  heading: {
    ...Typography.screenTitle,
    marginBottom: Spacing.xl,
  },
  clipboardChip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'center',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: BorderRadius.pill,
    borderWidth: 1,
    marginTop: Spacing.sm,
    gap: 8,
  },
  clipboardIcon: {
    fontSize: 14,
  },
  clipboardText: {
    fontSize: 15,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  errorContainer: {
    marginTop: Spacing.lg,
    paddingHorizontal: Spacing.md,
    alignItems: 'center',
  },
  errorText: {
    fontSize: 14,
    fontWeight: '500',
    textAlign: 'center',
    lineHeight: 20,
  },
  bottomArea: {
    paddingBottom: Spacing.sm,
  },
  primaryButton: {
    height: 58,
    borderRadius: BorderRadius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.25,
    shadowRadius: 18,
    elevation: 4,
  },
  primaryButtonText: {
    fontSize: 18,
    fontWeight: '600',
    letterSpacing: -0.3,
  },
});
