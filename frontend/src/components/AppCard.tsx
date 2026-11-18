import React from 'react';
import {
  Pressable,
  View,
  StyleSheet,
  StyleProp,
  ViewStyle,
} from 'react-native';
import { useTheme } from '../utils/theme';
import { BorderRadius, Spacing, Shadows } from '../utils/tokens';

export interface AppCardProps {
  children: React.ReactNode;
  variant?: 'flat' | 'elevated' | 'outlined';
  padding?: 'none' | 'sm' | 'md' | 'lg';
  radius?: 'md' | 'lg' | 'xl' | 'tile';
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  accessibilityLabel?: string;
}

/**
 * AppCard — Standardized 2027 Surface Container for Parallel Drive.
 * Replaces arbitrary bordered boxes with tonal surfaces, consistent radii,
 * and optional elevation.
 */
export default function AppCard({
  children,
  variant = 'flat',
  padding = 'md',
  radius = 'lg',
  onPress,
  style,
  testID,
  accessibilityLabel,
}: AppCardProps): React.ReactElement {
  const { colors, isDark } = useTheme();

  // Padding mapping
  const pad =
    padding === 'none'
      ? 0
      : padding === 'sm'
      ? Spacing.sm
      : padding === 'lg'
      ? Spacing.lg
      : Spacing.md;

  // Radius mapping
  const rad =
    radius === 'md'
      ? BorderRadius.md
      : radius === 'xl'
      ? BorderRadius.xl
      : radius === 'tile'
      ? BorderRadius.tile
      : BorderRadius.lg;

  // Surface background & border
  let backgroundColor: string;
  let borderColor: string | undefined;

  switch (variant) {
    case 'elevated':
      backgroundColor = isDark ? colors.surfaceElevated : colors.surfaceElevated;
      break;
    case 'outlined':
      backgroundColor = isDark ? colors.surfaceContainerLow : colors.surface;
      borderColor = colors.borderDefault;
      break;
    case 'flat':
    default:
      backgroundColor = isDark ? colors.surfaceContainer : colors.surfaceContainerLow;
      break;
  }

  const elevationStyle = variant === 'elevated' && !isDark ? Shadows.card : undefined;

  if (onPress) {
    return (
      <Pressable
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={accessibilityLabel}
        testID={testID}
        style={({ pressed }) => [
          styles.base,
          {
            padding: pad,
            borderRadius: rad,
            backgroundColor,
            borderColor,
            borderWidth: borderColor ? 1 : 0,
            opacity: pressed ? 0.9 : 1,
          },
          elevationStyle,
          style,
        ]}
      >
        {children}
      </Pressable>
    );
  }

  return (
    <View
      testID={testID}
      style={[
        styles.base,
        {
          padding: pad,
          borderRadius: rad,
          backgroundColor,
          borderColor,
          borderWidth: borderColor ? 1 : 0,
        },
        elevationStyle,
        style,
      ]}
    >
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  base: {
    overflow: 'hidden',
  },
});
