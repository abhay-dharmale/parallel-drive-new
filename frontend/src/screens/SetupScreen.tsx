import React, { useState, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RouteProp } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import AppIcon from '../components/AppIcon';
import { useAppState } from '../context/AppContext';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'Setup'>;
  route: RouteProp<RootStackParamList, 'Setup'>;
};

export default function SetupScreen({ navigation, route }: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const state = useAppState();
  const { mode } = route.params;
  const initialName = (route.params as any)?.initialName ?? state.user?.displayName ?? '';
  const shouldAutoFocus = (route.params as any)?.autoFocus ?? false;
  const [displayName, setDisplayName] = useState(initialName);

  const trimmed = displayName.trim();
  const isValid = trimmed.length >= 1 && trimmed.length <= 30;

  // Gracefully scale down font size for long names (never truncate)
  const nameFontSize = displayName.length > 18 ? 38 : displayName.length > 12 ? 48 : 60;

  const handleContinue = useCallback(() => {
    if (!isValid) return;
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
  }, [displayName, isValid, mode, navigation]);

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
          {/* Top Back Chevron */}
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

          {/* Center: "Your partner will see" + Dominant Name Input */}
          <View style={styles.inputArea}>
            <Text style={[styles.promptText, { color: colors.onSurfaceVariant }]}>
              Your partner will see
            </Text>

            <TextInput
              style={[
                styles.dominantInput,
                {
                  fontSize: nameFontSize,
                  color: colors.onBackground,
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
            <View style={[styles.underline, { backgroundColor: colors.divider }]} />

            {/* Right-aligned Counter Under Hairline */}
            <View style={styles.counterRow}>
              <Text style={[styles.counterText, { color: colors.onSurfaceVariant }]}>
                {displayName.length} / 30
              </Text>
            </View>
          </View>

          {/* Bottom Primary Button Pinned Above Keyboard */}
          <View style={styles.bottomArea}>
            <TouchableOpacity
              onPress={handleContinue}
              disabled={!isValid}
              activeOpacity={0.88}
              style={[
                styles.primaryButton,
                {
                  backgroundColor: isValid
                    ? colors.cobalt
                    : isDark
                    ? colors.surfaceContainerHigh
                    : 'rgba(27, 70, 245, 0.25)',
                  shadowColor: colors.cobalt,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel={mode === 'start' ? 'Create drive' : 'Continue'}
            >
              <Text
                style={[
                  styles.primaryButtonText,
                  { color: isValid ? '#FFFFFF' : isDark ? colors.outline : '#A0AEC0' },
                ]}
              >
                {mode === 'start' ? 'Create drive' : 'Continue'}
              </Text>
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
  inputArea: {
    flex: 1,
    justifyContent: 'center',
    paddingBottom: 60,
  },
  promptText: {
    fontSize: 16,
    fontWeight: '500',
    letterSpacing: -0.2,
    marginBottom: Spacing.sm,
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
  counterText: {
    fontSize: 13,
    fontWeight: '500',
    letterSpacing: 0,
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
