import React from 'react';
import {
  View,
  Text,
  Pressable,
  StyleSheet,
  StyleProp,
  ViewStyle,
} from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, Spacing } from '../utils/tokens';
import AppIcon from './AppIcon';

export interface AppHeaderProps {
  title: string;
  subtitle?: string;
  onBack?: () => void;
  rightElement?: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}

/**
 * AppHeader — Standardized Screen Header for Parallel Drive.
 * Left-aligned, high-contrast, confident typography with accessible back touch targets.
 */
export default function AppHeader({
  title,
  subtitle,
  onBack,
  rightElement,
  style,
}: AppHeaderProps): React.ReactElement {
  const { colors } = useTheme();

  return (
    <View style={[styles.headerContainer, style]}>
      <View style={styles.topRow}>
        {onBack ? (
          <Pressable
            onPress={onBack}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel="Go back"
            style={({ pressed }) => [
              styles.backButton,
              { opacity: pressed ? 0.7 : 1 },
            ]}
          >
            <AppIcon name="back" size={24} color={colors.ink} />
          </Pressable>
        ) : (
          <View style={styles.placeholder} />
        )}

        {rightElement ? (
          <View style={styles.rightContainer}>{rightElement}</View>
        ) : (
          <View style={styles.placeholder} />
        )}
      </View>

      <View style={styles.titleContainer}>
        <Text
          numberOfLines={2}
          style={[
            Typography.screenTitle,
            { color: colors.ink },
          ]}
        >
          {title}
        </Text>
        {subtitle ? (
          <Text
            style={[
              Typography.bodyMd,
              { color: colors.textSecondary, marginTop: Spacing.xs },
            ]}
          >
            {subtitle}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  headerContainer: {
    width: '100%',
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.md,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: 48,
    marginBottom: Spacing.sm,
  },
  backButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: -Spacing.xs,
  },
  rightContainer: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  placeholder: {
    width: 44,
  },
  titleContainer: {
    marginTop: Spacing.xs,
  },
});
