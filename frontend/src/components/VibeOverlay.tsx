import React, { useEffect, useRef, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Animated,
  TouchableOpacity,
  Platform,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { getVibeName, isLongNote, vibeDisplayMs } from '../utils/vibes';
import { participantColor } from '../utils/participants';

import AppIcon from './AppIcon';

export interface VibeItem {
  id: string;
  type: 'vibe' | 'message';
  emoji?: string;
  message?: string;
  fromName: string;
  fromUserId?: string | null;
  /** Sender's roster colour slot — colour + name identify them. */
  fromColorIndex?: number | null;
  targetedAtMe?: boolean;
  /** Coalesced repeats ("👋 ×3"). */
  count?: number;
}

interface VibeOverlayProps {
  vibe: VibeItem | null;
  onFinished?: () => void;
  isNavigating?: boolean;
  /** Music tab: anchor above the vibe bar/dock instead of the top.
   *  The top anchor (insets.top + 64) lands exactly on MusicTab's
   *  40pt "Music" heading (top bar 56 + padding 8), covering it —
   *  emulator find 2026-12-25. Null/undefined keeps top anchoring
   *  (Drive / navigation unchanged). */
  bottomOffset?: number | null;
}

export default function VibeOverlay({
  vibe,
  onFinished,
  isNavigating = false,
  bottomOffset = null,
}: VibeOverlayProps): React.ReactElement | null {
  const { colors, isDark } = useTheme();
  const insets = useSafeAreaInsets();

  const scale = useRef(new Animated.Value(0.6)).current;
  const opacity = useRef(new Animated.Value(0)).current;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeVibeIdRef = useRef<string | null>(null);
  const longNote = vibe ? isLongNote(vibe.type, vibe.message) : false;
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
        toValue: 0.8,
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

    if (activeVibeIdRef.current === vibe.id) {
      return;
    }

    activeVibeIdRef.current = vibe.id;
    cleanupTimer();

    // Haptics + visual only. The audible cue is played exactly once, by
    // AppContext's receive handlers — this overlay also fires for the
    // sender's own "You sent…" echo, which must stay silent, and it used
    // to double-play on the receiver as well.
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});

    scale.setValue(0.6);
    opacity.setValue(0);

    // Energetic spring entry
    Animated.parallel([
      Animated.spring(scale, {
        toValue: 1.0,
        tension: 110,
        friction: 6,
        useNativeDriver: true,
      }),
      Animated.timing(opacity, {
        toValue: 1,
        duration: 180,
        useNativeDriver: true,
      }),
    ]).start();

    // 3.5 seconds; 7 for a long note
    const currentId = vibe.id;
    timerRef.current = setTimeout(() => {
      if (activeVibeIdRef.current === currentId) {
        handleDismiss();
      }
    }, vibeDisplayMs(longNote));
  }, [vibe?.id, handleDismiss, cleanupTimer, vibe?.emoji, longNote]);

  if (!vibe) return null;

  const displayMessage = (vibe.message || getVibeName(vibe.emoji))
    .replace(/[\r\n]+/g, ' ')
    .trim();

  const topOffset = isNavigating
    ? insets.top + 130
    : insets.top + 64;
  const placement =
    bottomOffset !== null && !isNavigating
      ? { bottom: bottomOffset }
      : { top: topOffset };

  return (
    <View style={[styles.container, placement]} pointerEvents="box-none">
      <TouchableOpacity
        activeOpacity={0.92}
        onPress={handleDismiss}
        style={styles.touchableCard}
        accessibilityRole="button"
        accessibilityLabel="Dismiss vibe"
      >
        <Animated.View
          style={[
            styles.singleLineBubble,
            {
              backgroundColor: isDark
                ? 'rgba(10, 18, 42, 0.96)'
                : 'rgba(255, 255, 255, 0.98)',
              borderColor:
                vibe.fromColorIndex != null
                  ? participantColor(
                      { colorIndex: vibe.fromColorIndex },
                      { isDark }
                    )
                  : isDark
                    ? '#4D74FF'
                    : '#1B46F5',
              transform: [{ scale }],
              opacity,
            },
          ]}
        >
          {vibe.emoji ? (
            <Text style={styles.pillEmoji}>{vibe.emoji}</Text>
          ) : (
            <View style={[styles.pillDot, { backgroundColor: colors.cobalt }]} />
          )}

          {vibe.fromColorIndex != null ? (
            <View
              style={[
                styles.pillDot,
                {
                  backgroundColor: participantColor(
                    { colorIndex: vibe.fromColorIndex },
                    { isDark }
                  ),
                },
              ]}
            />
          ) : null}
          <View style={longNote ? styles.noteStack : styles.noteInline}>
          <Text
            numberOfLines={1}
            style={[
              styles.pillSender,
              longNote && styles.pillSenderFull,
              {
                color:
                  vibe.fromColorIndex != null
                    ? participantColor(
                        { colorIndex: vibe.fromColorIndex },
                        { isDark }
                      )
                    : isDark
                      ? '#A5B4FC'
                      : '#1B46F5',
              },
            ]}
          >
            {vibe.fromName.toUpperCase()}
            {vibe.targetedAtMe ? ' → YOU' : ''}:
          </Text>

          <Text
            style={[styles.pillText, { color: colors.textPrimary }]}
            numberOfLines={longNote ? 3 : 1}
            ellipsizeMode="tail"
          >
            {displayMessage}
            {(vibe.count ?? 1) > 1 ? ` ×${vibe.count}` : ''}
          </Text>
          </View>

          {/* Close Button */}
          <TouchableOpacity
            onPress={handleDismiss}
            style={styles.pillCloseBtn}
            hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
            accessibilityRole="button"
            accessibilityLabel="Dismiss vibe overlay"
          >
            <AppIcon name="close" size={14} color={colors.muted} />
          </TouchableOpacity>
        </Animated.View>
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 9999,
  },
  touchableCard: {
    alignItems: 'center',
    justifyContent: 'center',
    maxWidth: '92%',
  },
  singleLineBubble: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'nowrap',
    minHeight: 46,
    paddingVertical: 8,
    paddingHorizontal: 16,
    borderRadius: 23,
    borderWidth: 1.5,
    gap: 8,
    ...Shadows.ambient,
    maxWidth: '100%',
  },
  pillEmoji: {
    fontSize: 20,
    lineHeight: 24,
    includeFontPadding: false,
  },
  pillDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  pillSender: {
    maxWidth: '45%',
    ...Typography.labelMd,
    fontWeight: '800',
    letterSpacing: 0.5,
    includeFontPadding: false,
  },
  pillSenderFull: {
    maxWidth: '100%',
  },
  noteInline: {
    flexDirection: 'row',
    alignItems: 'center',
    flexShrink: 1,
    gap: 8,
  },
  noteStack: {
    flexShrink: 1,
    gap: 2,
  },
  pillText: {
    ...Typography.bodyMd,
    fontWeight: '600',
    flexShrink: 1,
    includeFontPadding: false,
  },
  pillCloseBtn: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 4,
  },
});
