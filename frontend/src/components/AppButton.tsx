import React from 'react';
import {
  Pressable,
  Text,
  ActivityIndicator,
  StyleSheet,
  StyleProp,
  ViewStyle,
  TextStyle,
  View,
} from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, BorderRadius, Spacing } from '../utils/tokens';
import AppIcon, { IconName } from './AppIcon';

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'destructive' | 'ghost';
export type ButtonSize = 'sm' | 'md' | 'lg';

export interface AppButtonProps {
  title?: string;
  onPress?: () => void;
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: IconName;
  iconPosition?: 'left' | 'right';
  iconOnly?: boolean;
  loading?: boolean;
  disabled?: boolean;
  fullWidth?: boolean;
  style?: StyleProp<ViewStyle>;
  textStyle?: StyleProp<TextStyle>;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  testID?: string;
}

/**
 * AppButton — Standardized 2027 Button System for Parallel Drive.
 * Enforces touch targets (min 44-48dp), consistent typography, accessible states,
 * and eliminates absolute positioning for icons.
 */
export default function AppButton({
  title,
  onPress,
  variant = 'primary',
  size = 'md',
  icon,
  iconPosition = 'left',
  iconOnly = false,
  loading = false,
  disabled = false,
  fullWidth = false,
  style,
  textStyle,
  accessibilityLabel,
  accessibilityHint,
  testID,
}: AppButtonProps): React.ReactElement {
  const { colors, isDark } = useTheme();

  // Dimensions by size
  const height = size === 'sm' ? 38 : size === 'lg' ? 56 : 48;
  const paddingHorizontal = iconOnly ? 0 : size === 'sm' ? Spacing.md : size === 'lg' ? Spacing.xl : Spacing.lg;
  const iconSize = size === 'sm' ? 18 : size === 'lg' ? 22 : 20;

  // Determine surface & text colors by variant
  let backgroundColor: string;
  let textColor: string;
  let borderColor: string | undefined;

  switch (variant) {
    case 'primary':
      // Blue is the one main action. Dark uses the deeper blue:
      // white on #4D74FF is 3.99:1, below the 4.5:1 minimum;
      // white on #3F63E8 passes (mockup 2).
      backgroundColor = disabled
        ? isDark
          ? '#1E293B'
          : '#E2E8F0'
        : isDark
          ? '#3F63E8'
          : colors.cobalt;
      textColor = disabled ? (isDark ? '#64748B' : '#94A3B8') : '#FFFFFF';
      break;
    case 'secondary':
      // Sage wash for everything that is not the one main action
      // (design audit decision 5): same T3 treatment as the drive
      // screen buttons.
      backgroundColor = disabled
        ? isDark
          ? '#141D3D'
          : '#F1F5F9'
        : isDark
          ? 'rgba(154,167,155,0.22)'
          : 'rgba(95,125,102,0.16)';
      borderColor = disabled
        ? undefined
        : isDark
          ? 'rgba(154,167,155,0.3)'
          : 'rgba(95,125,102,0.45)';
      textColor = disabled
        ? isDark
          ? '#64748B'
          : '#94A3B8'
        : isDark
          ? '#FFFFFF'
          : '#22301F';
      break;
    case 'outline':
      backgroundColor = 'transparent';
      borderColor = disabled ? (isDark ? 'rgba(255,255,255,0.06)' : 'rgba(10,18,48,0.06)') : colors.borderDefault;
      textColor = disabled ? (isDark ? '#64748B' : '#94A3B8') : colors.ink;
      break;
    case 'destructive':
      backgroundColor = disabled ? (isDark ? '#2D1515' : '#FEE2E2') : colors.error;
      // White on the dark theme's coral was 2.8:1.
      textColor = isDark ? '#2A0A0A' : '#FFFFFF';
      break;
    case 'ghost':
      backgroundColor = 'transparent';
      textColor = disabled ? (isDark ? '#64748B' : '#94A3B8') : colors.ink;
      break;
  }

  const typographyStyle = size === 'sm' ? Typography.labelSm : size === 'lg' ? Typography.titleMd : Typography.labelLg;
  // Honor explicit textStyle color overrides (e.g. light-mode sage wash ink
  // text) on icons and spinners so icon + label stay consistent in all themes.
  const flattenedTextStyle = textStyle ? StyleSheet.flatten(textStyle) : undefined;
  const contentColor =
    typeof flattenedTextStyle?.color === 'string' ? flattenedTextStyle.color : textColor;

  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || loading}
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel || title}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: disabled || loading, busy: loading }}
      testID={testID}
      style={({ pressed }) => [
        styles.base,
        {
          height,
          minWidth: iconOnly ? height : undefined,
          paddingHorizontal,
          backgroundColor,
          borderColor,
          borderWidth: borderColor ? 1 : 0,
          borderRadius: size === 'lg' ? BorderRadius.xl : BorderRadius.pill,
          width: fullWidth ? '100%' : undefined,
          opacity: pressed && !disabled && !loading ? 0.84 : 1,
        },
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator size="small" color={contentColor} />
      ) : (
        <View style={styles.contentRow}>
          {icon && iconPosition === 'left' && (
            <AppIcon
              name={icon}
              size={iconSize}
              color={contentColor}
              style={title && !iconOnly ? { marginRight: Spacing.sm } : undefined}
            />
          )}

          {!iconOnly && title ? (
            <Text
              numberOfLines={1}
              style={[
                typographyStyle,
                { color: textColor, fontWeight: '600' },
                textStyle,
              ]}
            >
              {title}
            </Text>
          ) : null}

          {icon && iconPosition === 'right' && !iconOnly && (
            <AppIcon
              name={icon}
              size={iconSize}
              color={contentColor}
              style={title ? { marginLeft: Spacing.sm } : undefined}
            />
          )}
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  base: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  contentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
});
