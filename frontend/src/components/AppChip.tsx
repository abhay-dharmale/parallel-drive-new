import React from 'react';
import {
  Pressable,
  Text,
  StyleSheet,
  StyleProp,
  ViewStyle,
  TextStyle,
  View,
} from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, BorderRadius, Spacing } from '../utils/tokens';
import AppIcon, { IconName } from './AppIcon';

export interface AppChipProps {
  label: string;
  selected?: boolean;
  icon?: IconName;
  onPress?: () => void;
  disabled?: boolean;
  style?: StyleProp<ViewStyle>;
  textStyle?: StyleProp<TextStyle>;
  accessibilityLabel?: string;
}

/**
 * AppChip — Standardized Chip / Filter component for Parallel Drive.
 * Replaces disparate badge designs with a unified pill selector.
 */
export default function AppChip({
  label,
  selected = false,
  icon,
  onPress,
  disabled = false,
  style,
  textStyle,
  accessibilityLabel,
}: AppChipProps): React.ReactElement {
  const { colors, isDark } = useTheme();

  const backgroundColor = selected
    ? colors.cobaltFill
    : isDark
    ? colors.surfaceContainer
    : colors.surfaceContainerLow;

  const textColor = selected
    ? '#FFFFFF'
    : disabled
    ? colors.textDisabled
    : colors.ink;

  const borderColor = selected
    ? colors.cobaltFill
    : isDark
    ? 'rgba(255, 255, 255, 0.08)'
    : 'rgba(10, 18, 48, 0.06)';

  return (
    <Pressable
      onPress={onPress}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      accessibilityLabel={accessibilityLabel || label}
      style={({ pressed }) => [
        styles.chip,
        {
          backgroundColor,
          borderColor,
          opacity: disabled ? 0.45 : pressed ? 0.85 : 1,
        },
        style,
      ]}
    >
      <View style={styles.contentRow}>
        {icon && (
          <AppIcon
            name={icon}
            size={16}
            color={textColor}
            style={styles.icon}
          />
        )}
        <Text
          numberOfLines={1}
          style={[
            Typography.labelMd,
            { color: textColor, fontWeight: selected ? '600' : '500' },
            textStyle,
          ]}
        >
          {label}
        </Text>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  chip: {
    height: 36,
    paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.pill,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  contentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  icon: {
    marginRight: Spacing.xs,
  },
});
