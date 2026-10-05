import React, { useEffect, useRef, useState, useCallback } from 'react';
import { View, Text, StyleSheet, Animated } from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';

export interface VibeItem {
  id: string;
  type: 'vibe' | 'message';
  emoji?: string;
  message?: string;
  fromName: string;
}

interface VibeOverlayProps {
  vibe: VibeItem | null;
  onFinished?: () => void;
}

export default function VibeOverlay({ vibe, onFinished }: VibeOverlayProps): React.ReactElement | null {
  const { colors, isDark } = useTheme();

  const scale = useRef(new Animated.Value(0.85)).current;
  const opacity = useRef(new Animated.Value(0)).current;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cleanup = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!vibe) return;

    cleanup();
    scale.setValue(0.85);
    opacity.setValue(0);

    // Spring in
    Animated.parallel([
      Animated.spring(scale, {
        toValue: 1.0,
        tension: 90,
        friction: 8,
        useNativeDriver: true,
      }),
      Animated.timing(opacity, {
        toValue: 1,
        duration: 180,
        useNativeDriver: true,
      }),
    ]).start();

    // Auto-dismiss after 950ms
    timerRef.current = setTimeout(() => {
      Animated.parallel([
        Animated.timing(scale, {
          toValue: 1.08,
          duration: 200,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          toValue: 0,
          duration: 200,
          useNativeDriver: true,
        }),
      ]).start(() => {
        onFinished?.();
      });
    }, 950);

    return cleanup;
  }, [vibe, scale, opacity, onFinished, cleanup]);

  if (!vibe) return null;

  return (
    <View style={styles.container} pointerEvents="none">
      <Animated.View
        style={[
          styles.bubble,
          {
            backgroundColor: isDark
              ? 'rgba(33, 44, 69, 0.95)'
              : 'rgba(255, 255, 255, 0.96)',
            borderColor: colors.divider,
            transform: [{ scale }],
            opacity,
          },
        ]}
      >
        {vibe.type === 'vibe' ? (
          <>
            <Text style={styles.vibeEmoji}>{vibe.emoji}</Text>
            <Text style={[styles.senderText, { color: colors.onSurface }]}>
              {vibe.fromName} sent this
            </Text>
          </>
        ) : (
          <>
            <Text style={styles.msgIcon}>💬</Text>
            <Text style={[styles.senderText, { color: colors.primary }]}>
              {vibe.fromName}
            </Text>
            <Text
              style={[styles.msgText, { color: colors.onSurface }]}
              numberOfLines={3}
            >
              {vibe.message}
            </Text>
          </>
        )}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 9000,
  },
  bubble: {
    minWidth: 170,
    maxWidth: 290,
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.xl,
    borderRadius: BorderRadius.xl,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    ...Shadows.ambient,
  },
  vibeEmoji: {
    fontSize: 64,
    lineHeight: 74,
    textAlign: 'center',
    marginBottom: Spacing.sm,
  },
  msgIcon: {
    fontSize: 28,
    marginBottom: Spacing.xs,
  },
  senderText: {
    ...Typography.labelLg,
    fontSize: 14,
    fontWeight: '600',
    textAlign: 'center',
    opacity: 0.9,
  },
  msgText: {
    ...Typography.bodyMd,
    fontSize: 15,
    lineHeight: 20,
    marginTop: Spacing.xs,
    textAlign: 'center',
    fontWeight: '500',
  },
});
