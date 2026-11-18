import React, { useEffect, useRef, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Animated,
  TouchableOpacity,
} from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import AppIcon from './AppIcon';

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

export default function VibeOverlay({
  vibe,
  onFinished,
}: VibeOverlayProps): React.ReactElement | null {
  const { colors, isDark } = useTheme();

  const scale = useRef(new Animated.Value(0.85)).current;
  const opacity = useRef(new Animated.Value(0)).current;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeVibeIdRef = useRef<string | null>(null);
  const onFinishedRef = useRef(onFinished);
  onFinishedRef.current = onFinished;

  const cleanupTimer = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const handleDismiss = useCallback(() => {
    cleanupTimer();
    activeVibeIdRef.current = null;
    Animated.parallel([
      Animated.timing(scale, {
        toValue: 0.9,
        duration: 150,
        useNativeDriver: true,
      }),
      Animated.timing(opacity, {
        toValue: 0,
        duration: 150,
        useNativeDriver: true,
      }),
    ]).start(() => {
      onFinishedRef.current?.();
    });
  }, [scale, opacity, cleanupTimer]);

  // Clean up on component unmount
  useEffect(() => {
    return () => {
      cleanupTimer();
    };
  }, [cleanupTimer]);

  useEffect(() => {
    if (!vibe) {
      activeVibeIdRef.current = null;
      cleanupTimer();
      return;
    }

    // Only start entry animation and dismiss timer when a NEW vibe arrives
    // This prevents parent re-renders (like the 1s elapsed timer tick) from resetting the timer
    if (activeVibeIdRef.current === vibe.id) {
      return;
    }

    activeVibeIdRef.current = vibe.id;
    cleanupTimer();

    scale.setValue(0.85);
    opacity.setValue(0);

    // Spring in
    Animated.parallel([
      Animated.spring(scale, {
        toValue: 1.0,
        tension: 80,
        friction: 8,
        useNativeDriver: true,
      }),
      Animated.timing(opacity, {
        toValue: 1,
        duration: 180,
        useNativeDriver: true,
      }),
    ]).start();

    // Display for 3.2 seconds
    const currentId = vibe.id;
    timerRef.current = setTimeout(() => {
      if (activeVibeIdRef.current === currentId) {
        handleDismiss();
      }
    }, 3200);
  }, [vibe?.id, handleDismiss, cleanupTimer]);

  if (!vibe) return null;

  return (
    <View style={styles.container} pointerEvents="box-none">
      <TouchableOpacity
        activeOpacity={0.92}
        onPress={handleDismiss}
        accessibilityRole="button"
        accessibilityLabel="Dismiss vibe"
      >
        <Animated.View
          style={[
            styles.bubble,
            {
              backgroundColor: isDark
                ? 'rgba(28, 38, 58, 0.96)'
                : 'rgba(255, 255, 255, 0.97)',
              borderColor: colors.divider,
              transform: [{ scale }],
              opacity,
            },
          ]}
        >
          {/* Close Button */}
          <TouchableOpacity
            onPress={handleDismiss}
            style={styles.closeBtn}
            hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
            accessibilityRole="button"
            accessibilityLabel="Dismiss vibe overlay"
          >
            <AppIcon name="close" size={18} color={colors.outline} />
          </TouchableOpacity>

          {vibe.type === 'vibe' ? (
            <View style={styles.vibeContent}>
              <Text style={styles.vibeEmoji}>{vibe.emoji}</Text>
              <Text style={[styles.senderText, { color: colors.onSurface }]}>
                {vibe.fromName} sent {vibe.emoji}
              </Text>
            </View>
          ) : (
            <View style={styles.msgContent}>
              <View style={styles.msgHeader}>
                <View style={[styles.msgDot, { backgroundColor: colors.primary }]} />
                <Text style={[styles.msgSender, { color: colors.primary }]}>
                  {vibe.fromName}
                </Text>
              </View>
              <Text
                style={[styles.msgText, { color: colors.onSurface }]}
                numberOfLines={3}
              >
                {vibe.message}
              </Text>
            </View>
          )}
        </Animated.View>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'flex-end',
    paddingBottom: 175, // Sits in the open gap below the map without obstructing driving view or top cards
    zIndex: 9000,
  },
  bubble: {
    minWidth: 200,
    maxWidth: 320,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    ...Shadows.ambient,
    position: 'relative',
  },
  closeBtn: {
    position: 'absolute',
    top: 8,
    right: 8,
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 1,
  },
  closeIcon: {
    fontSize: 14,
    fontWeight: '700',
  },
  vibeContent: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: Spacing.xs,
  },
  vibeEmoji: {
    fontSize: 48,
    lineHeight: 56,
    textAlign: 'center',
  },
  senderText: {
    ...Typography.labelMedium,
    fontWeight: '700',
    marginTop: 2,
    textAlign: 'center',
  },
  msgContent: {
    paddingRight: Spacing.sm,
  },
  msgHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 2,
  },
  msgDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  msgSender: {
    ...Typography.labelMedium,
    fontWeight: '700',
  },
  msgText: {
    ...Typography.bodyMedium,
    lineHeight: 20,
  },
});
