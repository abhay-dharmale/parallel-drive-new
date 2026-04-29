import React, { useRef, useCallback } from 'react';
import {
  View,
  TextInput,
  StyleSheet,
  NativeSyntheticEvent,
  TextInputKeyPressEventData,
} from 'react-native';
import { Colors, Spacing, BorderRadius } from '../utils/tokens';

interface SessionCodeInputProps {
  value: string;
  onChange: (value: string) => void;
  onComplete: () => void;
}

const CODE_LENGTH = 6;

export default function SessionCodeInput({
  value,
  onChange,
  onComplete,
}: SessionCodeInputProps): React.ReactElement {
  const inputsRef = useRef<Array<TextInput | null>>([]);

  const chars = value.toUpperCase().split('');

  const handleChange = useCallback(
    (text: string, index: number) => {
      const upper = text.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!upper) return;

      // Take the last character (handles paste into single field)
      const char = upper[upper.length - 1];
      const newChars = Array.from({ length: CODE_LENGTH }, (_, i) => chars[i] ?? '');
      newChars[index] = char;

      const newValue = newChars.join('').replace(/\s/g, '').slice(0, CODE_LENGTH);
      onChange(newValue);

      if (index < CODE_LENGTH - 1) {
        inputsRef.current[index + 1]?.focus();
      } else if (newValue.length === CODE_LENGTH) {
        inputsRef.current[index]?.blur();
        onComplete();
      }
    },
    [chars, onChange, onComplete]
  );

  const handleKeyPress = useCallback(
    (e: NativeSyntheticEvent<TextInputKeyPressEventData>, index: number) => {
      if (e.nativeEvent.key === 'Backspace') {
        const newChars = Array.from(
          { length: CODE_LENGTH },
          (_, i) => chars[i] ?? ''
        );

        if (newChars[index]) {
          newChars[index] = '';
          onChange(newChars.join('').trimEnd());
        } else if (index > 0) {
          newChars[index - 1] = '';
          onChange(newChars.join('').trimEnd());
          inputsRef.current[index - 1]?.focus();
        }
      }
    },
    [chars, onChange]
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
        if (cleaned.length === CODE_LENGTH) onComplete();
      }
    },
    [onChange, onComplete]
  );

  return (
    <View style={styles.container} accessibilityLabel="Enter 6-digit session code">
      {Array.from({ length: CODE_LENGTH }).map((_, i) => (
        <TextInput
          key={i}
          ref={(ref) => {
            inputsRef.current[i] = ref;
          }}
          style={[styles.box, chars[i] ? styles.boxFilled : styles.boxEmpty]}
          value={chars[i] ?? ''}
          onChangeText={(text) => {
            // Handle paste into any box: if multi-char input arrives, treat as paste
            if (text.length > 1) {
              handlePaste(text);
              return;
            }
            handleChange(text, i);
          }}
          onKeyPress={(e) => handleKeyPress(e, i)}
          maxLength={CODE_LENGTH} // allow full paste in one field
          autoCapitalize="characters"
          autoCorrect={false}
          keyboardType="default"
          selectTextOnFocus
          accessibilityLabel={`Code digit ${i + 1}`}
          textAlign="center"
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    gap: Spacing.sm,
    justifyContent: 'center',
    marginBottom: Spacing.xl,
  },
  box: {
    width: 46,
    height: 56,
    borderRadius: BorderRadius.md,
    // Typography spread intentionally avoided — TextInput and TextStyle
    // spreads conflict when mixed with StyleSheet. Use explicit properties.
    fontFamily: 'Manrope_600SemiBold',
    fontSize: 22,
    textAlign: 'center',
    textAlignVertical: 'center',
  },
  boxEmpty: {
    backgroundColor: Colors.surfaceContainerLow,
    color: Colors.onSurface,
  },
  boxFilled: {
    backgroundColor: Colors.primaryFixed,
    color: Colors.primary,
    fontFamily: 'Manrope_700Bold',
  },
});
