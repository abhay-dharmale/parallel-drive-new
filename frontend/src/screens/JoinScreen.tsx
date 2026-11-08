import React, { useState, useCallback, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
  ScrollView,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius, GradientCTA } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import { authFetch } from '../services/supabaseClient';
import { saveActiveSession } from '../services/sessionStorage';
import { useAppDispatch, useAppState, useSetupChannel } from '../context/AppContext';
import SessionCodeInput from '../components/SessionCodeInput';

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

  const [code, setCode] = useState(initialCode);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const nextCode = (route.params?.initialCode || route.params?.code || '').trim().toUpperCase();
    if (nextCode && nextCode.length === 6 && nextCode !== code) {
      setCode(nextCode);
    }
  }, [route.params?.initialCode, route.params?.code]);

  const handleJoin = useCallback(async () => {
    if (code.length !== 6) return;
    setLoading(true);
    setError(null);

    try {
      const response = await authFetch('/api/sessions/join', {
        method: 'POST',
        body: JSON.stringify({ displayName, code: code.toUpperCase() }),
      });

      const data = (await response.json()) as {
        sessionId?: string;
        userId?: string;
        creatorId?: string;
        partnerName?: string;
        error?: string;
      };

      if (!response.ok) {
        const serverError = data.error ?? '';
        if (
          serverError.toLowerCase().includes('not found') ||
          serverError.toLowerCase().includes('already started')
        ) {
          setError(
            'This session code has expired or already started. Ask your partner to share a new code.'
          );
        } else if (serverError.toLowerCase().includes('full')) {
          setError('This session already has two drivers. Only two people can share a drive.');
        } else if (serverError.toLowerCase().includes('own session')) {
          setError('You cannot join your own session. Share this code with your partner.');
        } else {
          setError(serverError || 'Failed to join session. Please try again.');
        }
        setLoading(false);
        return;
      }

      const myUserId = appState.user?.id ?? data.userId ?? '';

      dispatch({
        type: 'SET_USER',
        payload: { id: myUserId, displayName },
      });
      dispatch({
        type: 'SET_SESSION',
        payload: { id: data.sessionId ?? '', code: code.toUpperCase(), status: 'active' },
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
    }
  }, [code, displayName, dispatch, navigation, appState.user, setupChannel]);

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: colors.background }]}
      edges={['top', 'bottom']}
    >
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
        >
          <TouchableOpacity
            onPress={() => navigation.goBack()}
            style={styles.backButton}
            hitSlop={{ top: 12, left: 12, right: 12, bottom: 12 }}
          >
            <Text style={[styles.backText, { color: colors.primary }]}>← Back</Text>
          </TouchableOpacity>

          <View style={styles.main}>
            <Text style={[styles.heading, { color: colors.onBackground }]}>
              Enter Session Code
            </Text>
            <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
              Ask your partner to share the 6-digit code from their drive.
            </Text>

            <SessionCodeInput
              value={code}
              onChange={setCode}
              onComplete={handleJoin}
            />

            {error && (
              <View
                style={[
                  styles.errorBox,
                  { backgroundColor: colors.errorContainer },
                ]}
              >
                <Text style={[styles.errorText, { color: colors.error }]}>
                  {error}
                </Text>
              </View>
            )}
          </View>

          <TouchableOpacity
            onPress={handleJoin}
            disabled={code.length !== 6 || loading}
            activeOpacity={0.85}
            style={[
              styles.ctaWrapper,
              (code.length !== 6 || loading) && styles.ctaDisabled,
            ]}
            accessibilityRole="button"
          >
            {code.length === 6 && !loading ? (
              <LinearGradient
                colors={GradientCTA.colors}
                start={GradientCTA.start}
                end={GradientCTA.end}
                style={styles.ctaButton}
                pointerEvents="none"
              >
                <Text style={styles.ctaText}>Join Drive</Text>
              </LinearGradient>
            ) : (
              <View
                style={[
                  styles.ctaButton,
                  {
                    backgroundColor: isDark
                      ? colors.surfaceContainerHigh
                      : colors.surfaceContainer,
                  },
                ]}
              >
                {loading ? (
                  <ActivityIndicator color={colors.primary} size="small" />
                ) : (
                  <Text style={[styles.ctaText, { color: colors.outline }]}>
                    Join Drive
                  </Text>
                )}
              </View>
            )}
          </TouchableOpacity>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { flex: 1 },
  content: {
    flexGrow: 1,
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.lg,
    paddingBottom: Spacing.xl,
  },
  backButton: { marginBottom: Spacing.xl },
  backText: { ...Typography.bodyMd, fontWeight: '600' },
  main: { flex: 1, justifyContent: 'center', paddingBottom: Spacing.xxl },
  heading: {
    ...Typography.headlineLg,
    fontSize: 28,
    fontWeight: '800',
    marginBottom: Spacing.sm,
  },
  subtitle: {
    ...Typography.bodyLg,
    marginBottom: Spacing.xxl,
  },
  errorBox: {
    marginTop: Spacing.lg,
    padding: Spacing.md,
    borderRadius: BorderRadius.md,
  },
  errorText: { ...Typography.bodySm, fontWeight: '600' },
  ctaWrapper: { borderRadius: BorderRadius.xl, overflow: 'hidden' },
  ctaDisabled: { opacity: 0.5 },
  ctaButton: {
    paddingVertical: Spacing.lg,
    alignItems: 'center',
    borderRadius: BorderRadius.xl,
  },
  ctaText: {
    ...Typography.titleMd,
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '700',
  },
});
