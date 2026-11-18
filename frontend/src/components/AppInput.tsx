import React, { useState } from 'react';
import {
  View,
  TextInput,
  Text,
  Pressable,
  StyleSheet,
  StyleProp,
  ViewStyle,
  TextStyle,
  KeyboardTypeOptions,
  ReturnKeyTypeOptions,
} from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, BorderRadius, Spacing } from '../utils/tokens';
import AppIcon, { IconName } from './AppIcon';

export interface AppInputProps {
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
  placeholderTextColor?: string;
  label?: string;
  error?: string;
  icon?: IconName;
  showClearButton?: boolean;
  onClear?: () => void;
  disabled?: boolean;
  autoFocus?: boolean;
  autoCapitalize?: 'none' | 'sentences' | 'words' | 'characters';
  autoCorrect?: boolean;
  keyboardType?: KeyboardTypeOptions;
  returnKeyType?: ReturnKeyTypeOptions;
  onSubmitEditing?: () => void;
  secureTextEntry?: boolean;
  maxLength?: number;
  style?: StyleProp<ViewStyle>;
  inputStyle?: StyleProp<TextStyle>;
  testID?: string;
}

/**
 * AppInput — Standardized 2027 Text Input for Parallel Drive.
 * Provides active focus highlight, error messaging, optional leading icon,
 * clear action, and theme-aware surface styling.
 */
export default function AppInput({
  value,
  onChangeText,
  placeholder,
  placeholderTextColor,
  label,
  error,
  icon,
  showClearButton = true,
  onClear,
  disabled = false,
  autoFocus = false,
  autoCapitalize = 'sentences',
  autoCorrect = true,
  keyboardType = 'default',
  returnKeyType = 'done',
  onSubmitEditing,
  secureTextEntry = false,
  maxLength,
  style,
  inputStyle,
  testID,
}: AppInputProps): React.ReactElement {
  const { colors, isDark } = useTheme();
  const [isFocused, setIsFocused] = useState(false);

  const handleClear = () => {
    onChangeText('');
    onClear?.();
  };

  // Surface and border resolution
  const backgroundColor = isDark ? colors.surfaceContainerLow : colors.surface;
  const borderColor = error
    ? colors.error
    : isFocused
    ? colors.borderFocused
    : isDark
    ? 'rgba(255, 255, 255, 0.09)'
    : 'rgba(10, 18, 48, 0.08)';

  return (
    <View style={[styles.container, style]}>
      {label ? (
        <Text
          style={[
            Typography.labelMd,
            { color: error ? colors.error : colors.textSecondary, marginBottom: Spacing.xs },
          ]}
        >
          {label}
        </Text>
      ) : null}

      <View
        style={[
          styles.inputContainer,
          {
            backgroundColor,
            borderColor,
            opacity: disabled ? 0.5 : 1,
          },
        ]}
      >
        {icon && (
          <AppIcon
            name={icon}
            size={20}
            color={isFocused ? colors.cobalt : colors.muted}
            style={styles.leadingIcon}
          />
        )}

        <TextInput
          value={value}
          onChangeText={onChangeText}
          placeholder={placeholder}
          placeholderTextColor={placeholderTextColor || colors.muted}
          editable={!disabled}
          autoFocus={autoFocus}
          autoCapitalize={autoCapitalize}
          autoCorrect={autoCorrect}
          keyboardType={keyboardType}
          returnKeyType={returnKeyType}
          onSubmitEditing={onSubmitEditing}
          secureTextEntry={secureTextEntry}
          maxLength={maxLength}
          onFocus={() => setIsFocused(true)}
          onBlur={() => setIsFocused(false)}
          testID={testID}
          style={[
            styles.textInput,
            Typography.bodyMd,
            { color: colors.ink },
            inputStyle,
          ]}
        />

        {showClearButton && value.length > 0 && !disabled && (
          <Pressable
            onPress={handleClear}
            hitSlop={8}
            style={styles.clearButton}
            accessibilityRole="button"
            accessibilityLabel="Clear text"
          >
            <AppIcon name="close" size={16} color={colors.muted} />
          </Pressable>
        )}
      </View>

      {error ? (
        <Text style={[Typography.bodySm, { color: colors.error, marginTop: Spacing.xs }]}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: '100%',
  },
  inputContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 48,
    borderRadius: BorderRadius.md,
    borderWidth: 1.5,
    paddingHorizontal: Spacing.md,
  },
  leadingIcon: {
    marginRight: Spacing.sm,
  },
  textInput: {
    flex: 1,
    height: '100%',
    padding: 0,
  },
  clearButton: {
    padding: Spacing.xs,
    marginLeft: Spacing.xs,
  },
});
