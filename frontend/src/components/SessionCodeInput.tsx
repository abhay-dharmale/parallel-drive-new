import React, { useRef, useCallback, useEffect } from 'react';
import {
  View,
  TextInput,
  StyleSheet,
  NativeSyntheticEvent,
  TextInputKeyPressEventData,
} from 'react-native';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSequence,
  withTiming,
} from 'react-native-reanimated';
import { Spacing, BorderRadius } from '../utils/tokens';
import { useTheme } from '../utils/theme';

interface SessionCodeInputProps {
  value: string;
  onChange: (value: string) => void;
  onComplete?: () => void;
  isError?: boolean;
}

const CODE_LENGTH = 6;

export default function SessionCodeInput({
  value,
  onChange,
  onComplete,
  isError = false,
}: SessionCodeInputProps): React.ReactElement {
  const { colors, isDark } = useTheme();
  const inputsRef = useRef<Array<TextInput | null>>([]);
  const shakeX = useSharedValue(0);

  const cleanChars = value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LENGTH).split('');

  // Trigger shake animation on error
  useEffect(() => {
    if (isError) {
      shakeX.value = withSequence(
        withTiming(-8, { duration: 50 }),
        withTiming(8, { duration: 50 }),
        withTiming(-6, { duration: 50 }),
        withTiming(6, { duration: 50 }),
        withTiming(-3, { duration: 50 }),
        withTiming(0, { duration: 50 })
      );
    }
  }, [isError, shakeX]);

  const animatedShakeStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: shakeX.value }],
  }));

  const handleChange = useCallback(
    (text: string, index: number) => {
      const upper = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!upper) {
        const newChars = Array.from({ length: CODE_LENGTH }, (_, i) => cleanChars[i] ?? '');
        newChars[index] = '';
        onChange(newChars.join(''));
        return;
      }

      const char = upper[upper.length - 1];
      const newChars = Array.from({ length: CODE_LENGTH }, (_, i) => cleanChars[i] ?? '');
      newChars[index] = char;

      const newValue = newChars.join('').slice(0, CODE_LENGTH);
      onChange(newValue);

      if (index < CODE_LENGTH - 1) {
        inputsRef.current[index + 1]?.focus();
      } else if (newValue.length === CODE_LENGTH) {
        inputsRef.current[index]?.blur();
        if (onComplete) onComplete();
      }
    },
    [cleanChars, onChange, onComplete]
  );

  const handleKeyPress = useCallback(
    (e: NativeSyntheticEvent<TextInputKeyPressEventData>, index: number) => {
      if (e.nativeEvent.key === 'Backspace') {
        const newChars = Array.from(
          { length: CODE_LENGTH },
          (_, i) => cleanChars[i] ?? ''
        );

        if (newChars[index]) {
          newChars[index] = '';
          onChange(newChars.join(''));
        } else if (index > 0) {
          newChars[index - 1] = '';
          onChange(newChars.join(''));
          inputsRef.current[index - 1]?.focus();
        }
      }
    },
    [cleanChars, onChange]
  );

  const handlePaste = useCallback(
    (text: string) => {
      const cleaned = text
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, CODE_LENGTH);
      if (cleaned.length > 0) {
        onChange(cleaned);
        const nextIndex = Math.min(cleaned.length, CODE_LENGTH - 1);
        inputsRef.current[nextIndex]?.focus();
      }
    },
    [onChange]
  );

  // Active cell index: first empty cell
  const activeIndex = Math.min(cleanChars.length, CODE_LENGTH - 1);

  return (
    <Animated.View
      style={[styles.container, animatedShakeStyle]}
      accessibilityLabel="Enter 6-digit session code"
    >
      {Array.from({ length: CODE_LENGTH }).map((_, i) => {
        const char = cleanChars[i] ?? '';
        const isCurrentActive = i === activeIndex && cleanChars.length < CODE_LENGTH;

        return (
          <TextInput
            key={i}
            ref={(ref) => {
              inputsRef.current[i] = ref;
            }}
            style={[
              styles.cell,
              {
                backgroundColor: isDark ? colors.surface : colors.surface,
                borderColor: isError
                  ? colors.error
                  : isCurrentActive
                  ? colors.cobalt
                  : char
                  ? colors.line
                  : colors.line,
                borderWidth: isCurrentActive ? 2 : 1.5,
                color: isError ? colors.error : colors.onBackground,
              },
            ]}
            value={char}
            onChangeText={(text) => {
              if (text.length > 1) {
                handlePaste(text);
                return;
              }
              handleChange(text, i);
            }}
            onKeyPress={(e) => handleKeyPress(e, i)}
            maxLength={CODE_LENGTH}
            autoCapitalize="characters"
            autoCorrect={false}
            keyboardType="default"
            selectTextOnFocus
            accessibilityLabel={`Code digit ${i + 1}`}
            textAlign="center"
          />
        );
      })}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    gap: 8,
    justifyContent: 'center',
    marginVertical: Spacing.lg,
  },
  cell: {
    width: 46,
    height: 62,
    borderRadius: BorderRadius.codeCell,
    fontSize: 26,
    fontWeight: '700',
    textAlign: 'center',
    textAlignVertical: 'center',
    letterSpacing: 0,
  },
});
