import React, { useState, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius, GradientCTA } from '../utils/tokens';
import { useTheme } from '../utils/theme';

import { useAppState } from '../context/AppContext';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'Setup'>;
  route: RouteProp<RootStackParamList, 'Setup'>;
};

export default function SetupScreen({ navigation, route }: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const state = useAppState();
  const { mode } = route.params;
  const [displayName, setDisplayName] = useState(state.user?.displayName || 'Driver');

  const isValid = displayName.trim().length >= 1 && displayName.trim().length <= 30;

  const handleContinue = useCallback(() => {
    if (!isValid) return;
    const name = displayName.trim();

    if (mode === 'start') {
      navigation.navigate('Destination', {
        displayName: name,
        sessionId: '', // will be set after session creation in DestinationScreen
        mode: 'start',
      });
    } else {
      navigation.navigate('Join', { displayName: name });
    }
  }, [displayName, isValid, mode, navigation]);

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
          {/* Back */}
          <TouchableOpacity
            onPress={() => navigation.goBack()}
            style={styles.backButton}
            hitSlop={{ top: 12, left: 12, right: 12, bottom: 12 }}
          >
            <Text style={[styles.backText, { color: colors.primary }]}>← Back</Text>
          </TouchableOpacity>

          <View style={styles.main}>
            <Text style={[styles.heading, { color: colors.onBackground }]}>
              {mode === 'start' ? 'Start a Drive' : 'Join a Drive'}
            </Text>
            <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
              What should your partner call you?
            </Text>

            <View style={styles.inputWrapper}>
              <TextInput
                style={[
                  styles.input,
                  {
                    backgroundColor: isDark
                      ? colors.surfaceContainer
                      : colors.surfaceContainerLow,
                    color: colors.onSurface,
                    borderColor: colors.divider,
                  },
                ]}
                placeholder="Your name or nickname"
                placeholderTextColor={colors.outline}
                value={displayName}
                onChangeText={setDisplayName}
                maxLength={30}
                autoCapitalize="words"
                returnKeyType="done"
                onSubmitEditing={handleContinue}
                accessibilityLabel="Enter your display name"
              />
              {displayName.length > 0 && (
                <Text style={[styles.charCount, { color: colors.outline }]}>
                  {displayName.length}/30
                </Text>
              )}
            </View>
          </View>

          <TouchableOpacity
            onPress={handleContinue}
            disabled={!isValid}
            activeOpacity={0.85}
            style={[styles.ctaWrapper, !isValid && styles.ctaDisabled]}
            accessibilityRole="button"
            accessibilityLabel="Continue"
          >
            {isValid ? (
              <LinearGradient
                colors={GradientCTA.colors}
                start={GradientCTA.start}
                end={GradientCTA.end}
                style={styles.ctaButton}
                pointerEvents="none"
              >
                <Text style={styles.ctaText}>Continue</Text>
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
                <Text style={[styles.ctaText, { color: colors.outline }]}>
                  Continue
                </Text>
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
  backText: {
    ...Typography.bodyMd,
    fontWeight: '600',
  },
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
  inputWrapper: { position: 'relative' },
  input: {
    ...Typography.bodyLg,
    borderRadius: BorderRadius.lg,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md + 2,
    paddingRight: 60,
    borderWidth: 1,
  },
  charCount: {
    ...Typography.labelMd,
    position: 'absolute',
    right: Spacing.md,
    top: '50%',
    transform: [{ translateY: -8 }],
  },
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
