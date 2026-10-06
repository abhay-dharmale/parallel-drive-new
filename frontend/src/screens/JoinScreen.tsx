import React, { useState, useCallback } from 'react';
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
import { Colors, Typography, Spacing, BorderRadius, GradientCTA } from '../utils/tokens';
import { authFetch } from '../services/supabaseClient';
import { useAppDispatch, useAppState, useSetupChannel } from '../context/AppContext';
import SessionCodeInput from '../components/SessionCodeInput';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'Join'>;
  route: RouteProp<RootStackParamList, 'Join'>;
};

export default function JoinScreen({ navigation, route }: Props): React.ReactElement {
  const { displayName } = route.params;
  const dispatch = useAppDispatch();
  const appState = useAppState();
  const setupChannel = useSetupChannel();

  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
        // Map backend error messages to user-friendly text
        if (serverError.toLowerCase().includes('not found') || serverError.toLowerCase().includes('already started')) {
          setError('This session code has expired or already started. Ask your partner to share a new code.');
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
      const sessionId = data.sessionId ?? '';
      const creatorId = data.creatorId ?? '';

      // Never navigate into Active Drive with an incomplete session payload.
      // A successful HTTP response without these identifiers is a backend/
      // serialization failure, not a valid join.
      if (!sessionId || !myUserId || !creatorId) {
        throw new Error('Join response was incomplete');
      }

      dispatch({
        type: 'SET_USER',
        payload: { id: myUserId, displayName },
      });
      dispatch({
        type: 'SET_SESSION',
        payload: { id: sessionId, code: code.toUpperCase(), status: 'active' },
      });
      dispatch({
        type: 'PARTNER_CONNECTED',
        payload: { id: creatorId, displayName: data.partnerName ?? 'Driver' },
      });

      // The joiner does not receive the creator's postgres_changes event, so it
      // must create its own realtime channel immediately after joining.
      const channel = setupChannel(sessionId, myUserId);
      if (!channel) {
        throw new Error('Could not establish the drive realtime channel');
      }

      channel.send({
        type: 'broadcast',
        event: 'music_sync_request',
        payload: { userId: myUserId },
      }).catch(() => {});

      navigation.navigate('Destination', {
        displayName,
        sessionId,
        mode: 'join',
        partnerName: data.partnerName,
      });
    } catch {
      setError('Connection error. Check your internet and try again.');
    } finally {
      setLoading(false);
    }
  }, [code, displayName, dispatch, navigation, appState.user]);

  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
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
            <Text style={styles.backText}>← Back</Text>
          </TouchableOpacity>

          <View style={styles.main}>
            <Text style={styles.heading}>Enter Session Code</Text>
            <Text style={styles.subtitle}>
              Ask your partner to share the 6-digit code from their drive.
            </Text>

            <SessionCodeInput
              value={code}
              onChange={setCode}
              onComplete={handleJoin}
            />

            {error && (
              <View style={styles.errorBox}>
                <Text style={styles.errorText}>{error}</Text>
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
              >
                <Text style={styles.ctaText}>Join Drive</Text>
              </LinearGradient>
            ) : (
              <View style={[styles.ctaButton, styles.ctaDisabledBg]}>
                {loading ? (
                  <ActivityIndicator color={Colors.primary} size="small" />
                ) : (
                  <Text style={[styles.ctaText, { color: Colors.outline }]}>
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
  container: { flex: 1, backgroundColor: Colors.background },
  content: {
    flexGrow: 1,
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.lg,
    paddingBottom: Spacing.xl,
  },
  backButton: { marginBottom: Spacing.xl },
  backText: { ...Typography.bodyMd, color: Colors.primary },
  main: { flex: 1, justifyContent: 'center', paddingBottom: Spacing.xxl },
  heading: {
    ...Typography.headlineLg,
    color: Colors.onBackground,
    marginBottom: Spacing.sm,
  },
  subtitle: {
    ...Typography.bodyLg,
    color: Colors.onSurfaceVariant,
    marginBottom: Spacing.xxl,
  },
  errorBox: {
    marginTop: Spacing.lg,
    padding: Spacing.md,
    backgroundColor: Colors.errorContainer,
    borderRadius: BorderRadius.md,
  },
  errorText: { ...Typography.bodyMd, color: Colors.error },
  ctaWrapper: { borderRadius: BorderRadius.xl, overflow: 'hidden' },
  ctaDisabled: { opacity: 0.5 },
  ctaButton: {
    paddingVertical: Spacing.lg,
    alignItems: 'center',
    borderRadius: BorderRadius.xl,
  },
  ctaDisabledBg: { backgroundColor: Colors.surfaceContainerHigh },
  ctaText: { ...Typography.titleMd, color: Colors.onPrimary, fontSize: 17 },
});
