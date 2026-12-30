import React, { useState, useCallback, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  Pressable,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, FontFamilies } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import { useKeyboardHeight } from '../utils/useKeyboardHeight';
import { usePrivacyConsent } from '../hooks/usePrivacyConsent';
import PrivacyDisclosureModal from '../components/PrivacyDisclosureModal';
import AppIcon from '../components/AppIcon';
import AppButton from '../components/AppButton';
import { useAppState } from '../context/AppContext';
import { warmUpBackendAndAuth } from '../services/supabaseClient';
import { useTapGuard } from '../hooks/useTapGuard';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'Setup'>;
  route: RouteProp<RootStackParamList, 'Setup'>;
};

export default function SetupScreen({ navigation, route }: Props): React.ReactElement {
  const { colors, isDark, toggleTheme } = useTheme();
  const { isKeyboardVisible } = useKeyboardHeight();
  const { askConsent, acknowledge } = usePrivacyConsent();
  const state = useAppState();
  const { mode } = route.params;
  const rawInitial = ((route.params as any)?.initialName ??
    state.user?.displayName ??
    '') as string;
  // Role defaults: the create flow starts from "Driver", the join
  // flow from "Partner". A stored name that is itself just a role
  // word (Driver / Partner / Joiner, any casing) counts as "no real
  // name yet" and is replaced by the current flow's default — the old
  // logic only converted some pairings, so a user who last joined as
  // "Partner" saw "Partner" pre-filled when creating a drive. A
  // genuine custom name is always kept.
  const ROLE_WORDS = ['driver', 'partner', 'joiner'];
  const isRoleWord = ROLE_WORDS.includes(rawInitial.trim().toLowerCase());
  const initialName =
    !rawInitial.trim() || isRoleWord
      ? mode === 'start'
        ? 'Driver'
        : 'Partner'
      : rawInitial;
  const shouldAutoFocus = (route.params as any)?.autoFocus ?? false;
  const [displayName, setDisplayName] = useState(initialName);

  const trimmed = displayName.trim();
  const isValid = trimmed.length >= 1 && trimmed.length <= 30;

  // Warm Supabase anonymous auth & backend edge lambda while user enters name
  useEffect(() => {
    warmUpBackendAndAuth();
  }, []);

  // Gracefully scale down font size for long names (never truncate)
  const nameFontSize = displayName.length > 18 ? 38 : displayName.length > 12 ? 48 : 60;

  const continueGuard = useTapGuard();
  const handleContinue = useCallback(() => {
    if (!isValid) return;
    // PR-4: double-tap (or tap + keyboard Done) must not push two
    // Destination/Join screens.
    if (!continueGuard.tryAcquire('setup-continue', 600)) return;
    const name = displayName.trim();

    if (mode === 'start') {
      navigation.navigate('Destination', {
        displayName: name,
        sessionId: '', // created in DestinationScreen
        mode: 'start',
      });
    } else {
      navigation.navigate('Join', { displayName: name });
    }
  }, [displayName, isValid, mode, navigation, continueGuard]);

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

          {/* Center: "Others in your drive will see" + Dominant Name Input */}
          <View style={styles.inputArea}>
            <Text style={[Typography.secondary2027, { color: colors.textSecondary, marginBottom: Spacing.sm }]}>
              Others in your drive will see
            </Text>

            <TextInput
              style={[
                styles.dominantInput,
                {
                  fontSize: nameFontSize,
                  color: colors.textPrimary,
                  fontFamily: FontFamilies.headline,
                },
              ]}
              placeholder="Your name"
              placeholderTextColor={colors.outline}
              value={displayName}
              onChangeText={setDisplayName}
              maxLength={30}
              autoCapitalize="words"
              autoFocus={shouldAutoFocus}
              cursorColor={colors.cobalt}
              selectionColor={colors.cobalt}
              returnKeyType="done"
              onSubmitEditing={handleContinue}
              accessibilityLabel="Your name"
            />

            {/* Subtle Hairline Underline */}
            <View style={[styles.underline, { backgroundColor: colors.borderSubtle }]} />

            {/* Right-aligned Counter Under Hairline */}
            <View style={styles.counterRow}>
              <Text style={[Typography.labelSm, { color: colors.textSecondary }]}>
                {displayName.length} / 30
              </Text>
            </View>
          </View>

          {/* Bottom Primary Button Pinned Above Keyboard */}
          <View style={styles.bottomArea}>
            <AppButton
              title={mode === 'start' ? 'Create drive' : 'Continue'}
              size="lg"
              variant="primary"
              fullWidth
              disabled={!isValid || continueGuard.isBusy('setup-continue')}
              onPress={handleContinue}
              accessibilityLabel={mode === 'start' ? 'Create drive' : 'Continue'}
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
  inputArea: {
    flex: 1,
    justifyContent: 'center',
    paddingBottom: 60,
  },
  dominantInput: {
    fontWeight: '700',
    letterSpacing: -1.5,
    paddingVertical: Spacing.xs,
    paddingHorizontal: 0,
    margin: 0,
  },
  underline: {
    height: 1.5,
    width: '100%',
    marginTop: Spacing.xs,
  },
  counterRow: {
    alignItems: 'flex-end',
    marginTop: Spacing.xs,
  },
  bottomArea: {
    paddingBottom: Spacing.sm,
  },
});
