import React, { useState, useCallback, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  TextInput,
  Keyboard,
  BackHandler,
  Platform,
  Animated,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Spacing, BorderRadius, Typography } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import { useChannel, useAppState, broadcastVibe, broadcastMessage } from '../context/AppContext';
import { useKeyboardHeight } from '../utils/useKeyboardHeight';

import AppIcon, { IconName } from './AppIcon';

export interface StatusItem {
  id: string;
  label: string;
  icon: IconName;
  emoji: string;
}

export const STATUS_TILES: StatusItem[] = [
  { id: 'jamming', label: 'Jamming', icon: 'jamming', emoji: '🎶' },
  { id: 'low_fuel', label: 'Low Fuel', icon: 'low-fuel', emoji: '⛽' },
  { id: 'pit_stop', label: 'Pit Stop', icon: 'pit-stop', emoji: '🛑' },
  { id: 'coffee', label: 'Coffee', icon: 'coffee', emoji: '☕' },
  { id: 'food_stop', label: 'Food Stop', icon: 'food-stop', emoji: '🍴' },
  { id: 'need_break', label: 'Need Break', icon: 'need-break', emoji: '🌙' },
  { id: 'wave', label: 'Wave', icon: 'hello', emoji: '👋' },
  { id: 'heart', label: 'Love It', icon: 'heart', emoji: '❤️' },
];

// Per-vibe tint language, matching the quick-vibe bar on the drive
// screen: a soft tinted pill behind the icon, the tint's strong colour
// on the icon itself. The emoji is NOT rendered any more — it is only
// the value sent to the partner (their overlay renders it big).
const VIBE_TINTS: Record<
  string,
  { darkBg: string; lightBg: string; darkColor: string; lightColor: string }
> = {
  jamming: {
    darkBg: 'rgba(99, 102, 241, 0.18)',
    lightBg: 'rgba(27, 70, 245, 0.10)',
    darkColor: '#A5B4FC',
    lightColor: '#1B46F5',
  },
  low_fuel: {
    darkBg: 'rgba(245, 158, 11, 0.16)',
    lightBg: 'rgba(245, 158, 11, 0.12)',
    darkColor: '#FBBF24',
    lightColor: '#D97706',
  },
  pit_stop: {
    darkBg: 'rgba(239, 68, 68, 0.16)',
    lightBg: 'rgba(239, 68, 68, 0.10)',
    darkColor: '#F87171',
    lightColor: '#DC2626',
  },
  coffee: {
    darkBg: 'rgba(16, 185, 129, 0.16)',
    lightBg: 'rgba(15, 77, 56, 0.10)',
    darkColor: '#5CE0A8',
    lightColor: '#0F4D38',
  },
  food_stop: {
    darkBg: 'rgba(249, 115, 22, 0.16)',
    lightBg: 'rgba(249, 115, 22, 0.12)',
    darkColor: '#FB923C',
    lightColor: '#EA580C',
  },
  need_break: {
    darkBg: 'rgba(139, 92, 246, 0.18)',
    lightBg: 'rgba(139, 92, 246, 0.12)',
    darkColor: '#C4B5FD',
    lightColor: '#7C3AED',
  },
  wave: {
    darkBg: 'rgba(56, 189, 248, 0.16)',
    lightBg: 'rgba(56, 189, 248, 0.12)',
    darkColor: '#7DD3FC',
    lightColor: '#0284C7',
  },
  heart: {
    darkBg: 'rgba(236, 72, 153, 0.16)',
    lightBg: 'rgba(236, 72, 153, 0.12)',
    darkColor: '#F9A8D4',
    lightColor: '#DB2777',
  },
};

// Custom notes always travel with the speech-balloon emoji — the note
// text is the content, a per-note emoji picker was clutter.
const NOTE_EMOJI = '💬';

interface Props {
  visible: boolean;
  onClose: () => void;
  partnerName?: string;
  initialSelectedId?: string;
  onSendVibe?: (emoji: string, label: string) => void;
  onSendMessage?: (message: string, emoji?: string) => void;
}

export default function StatusSheet({
  visible,
  onClose,
  partnerName = 'Partner',
  initialSelectedId,
  onSendVibe,
  onSendMessage,
}: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const channel = useChannel();
  const appState = useAppState();
  const { keyboardHeight } = useKeyboardHeight();

  const [selectedId, setSelectedId] = useState<string | null>(initialSelectedId ?? null);
  const [customText, setCustomText] = useState('');
  const [sentToast, setSentToast] = useState<string | null>(null);
  const insets = useSafeAreaInsets();

  const isMountedRef = useRef(true);
  const fadeAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Dismiss smoothly on Android hardware Back while open
  useEffect(() => {
    if (!visible) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      Keyboard.dismiss();
      onClose();
      return true;
    });
    return () => sub.remove();
  }, [visible, onClose]);

  // Reset inputs when opened/closed
  useEffect(() => {
    if (visible) {
      setSelectedId(null);
      setCustomText('');
      setSentToast(null);
      Animated.timing(fadeAnim, {
        toValue: 1,
        duration: 120,
        useNativeDriver: true,
      }).start();
    }
  }, [visible, fadeAnim]);

  // Handle 1-tap quick vibe selection
  const handleSelectStatus = useCallback(
    async (item: StatusItem) => {
      setSelectedId(item.id);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      // No sound on SEND: the vibe cue is for the receiving device only
      // (played in AppContext's vibe handlers). The sender keeps haptic
      // feedback. Previously the cue played here AND in the screen's send
      // handler AND in the overlay — up to 3 plays per sent vibe.

      if (onSendVibe) {
        onSendVibe(item.emoji, item.label);
      } else if (channel) {
        broadcastVibe(channel, item.emoji, appState.user?.displayName || 'Driver', undefined, appState.user?.id);
      }

      // Feedback is the header subtitle swap only — no banner.
      setSentToast(`✓ ${item.label} sent`);

      setTimeout(() => {
        if (isMountedRef.current) {
          setSelectedId(null);
          setSentToast(null);
          onClose();
        }
      }, 700);
    },
    [channel, appState.user?.displayName, onSendVibe, onClose]
  );

  // Handle sending custom text message
  const handleSendCustomMessage = useCallback(() => {
    const trimmed = customText.trim();
    if (!trimmed) return;

    Keyboard.dismiss();
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    // No sound on send — receiver-only cue (see handleSelectStatus).

    if (onSendMessage) {
      onSendMessage(trimmed, NOTE_EMOJI);
    } else if (channel) {
      broadcastMessage(channel, trimmed, appState.user?.displayName || 'Driver', NOTE_EMOJI, appState.user?.id);
    }

    setSentToast(`✓ Note sent to ${partnerName}`);

    setTimeout(() => {
      if (isMountedRef.current) {
        setCustomText('');
        setSentToast(null);
        onClose();
      }
    }, 700);
  }, [customText, partnerName, onSendMessage, channel, appState.user?.displayName, onClose]);

  const canSend = customText.trim().length > 0;

  if (!visible) return <></>;

  return (
    <View style={styles.overlayRoot} pointerEvents="box-none">
      {/* Keyboard handling is measured, not assumed: the shipped build is
          edge-to-edge (Expo SDK 55 default), where adjustResize never
          resizes the window, and RN's KeyboardAvoidingView with no Android
          behavior renders as a plain View — the sheet previously had NO
          working lift and the keyboard covered/jumped it. Instead we pad
          the bottom-anchored backdrop by the actual IME height from
          useKeyboardHeight: one mechanism, exact height, both platforms. */}
      <View style={[styles.backdrop, { paddingBottom: keyboardHeight }]}>
        <TouchableOpacity
          style={styles.backdropDismiss}
          activeOpacity={1}
          onPress={() => {
            Keyboard.dismiss();
            onClose();
          }}
        />
        <Animated.View
          style={[
            styles.sheetContainer,
            {
              opacity: fadeAnim,
              backgroundColor: isDark ? 'rgba(15, 22, 49, 0.98)' : '#FFFFFF',
              borderColor: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(10, 18, 48, 0.1)',
              paddingBottom: Math.max(insets.bottom + 12, 24),
            },
          ]}
        >
          {/* Drag Handle */}
          <View style={styles.handleContainer}>
            <View
              style={[
                styles.handle,
                { backgroundColor: isDark ? 'rgba(255, 255, 255, 0.25)' : 'rgba(10, 18, 48, 0.2)' },
              ]}
            />
          </View>

          {/* Header — the subtitle doubles as the sent confirmation */}
          <View style={styles.header}>
            <View style={styles.headerTextContainer}>
              <Text style={[styles.title, { color: colors.onBackground }]}>Send a vibe</Text>
              <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
                {sentToast ? sentToast : `To ${partnerName}`}
              </Text>
            </View>
            <TouchableOpacity
              onPress={() => {
                Keyboard.dismiss();
                onClose();
              }}
              style={[
                styles.closeBtn,
                {
                  backgroundColor: isDark
                    ? 'rgba(255, 255, 255, 0.08)'
                    : 'rgba(10, 18, 48, 0.05)',
                },
              ]}
              hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
              accessibilityRole="button"
              accessibilityLabel="Close status sheet"
            >
              <AppIcon name="close" size={16} color={colors.onBackground} />
            </TouchableOpacity>
          </View>

          {/* ── Quick Vibes (first — the 1-tap path is the point) ── */}
          <View style={styles.grid}>
            {STATUS_TILES.map((item) => {
              const isSelected = selectedId === item.id;
              const tint = VIBE_TINTS[item.id];
              return (
                <TouchableOpacity
                  key={item.id}
                  onPress={() => handleSelectStatus(item)}
                  activeOpacity={0.75}
                  style={[
                    styles.tile,
                    {
                      backgroundColor: isSelected
                        ? colors.cobalt
                        : isDark
                        ? 'rgba(255, 255, 255, 0.05)'
                        : '#F4F6FC',
                      borderColor: isSelected
                        ? colors.cobalt
                        : isDark
                        ? 'rgba(255, 255, 255, 0.08)'
                        : 'rgba(10, 18, 48, 0.08)',
                    },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel={`Send status ${item.label}`}
                >
                  <View
                    style={[
                      styles.tileIconPill,
                      {
                        backgroundColor: isSelected
                          ? 'rgba(255, 255, 255, 0.22)'
                          : isDark
                          ? tint.darkBg
                          : tint.lightBg,
                      },
                    ]}
                  >
                    <AppIcon
                      name={item.icon}
                      size={18}
                      color={isSelected ? '#FFFFFF' : isDark ? tint.darkColor : tint.lightColor}
                    />
                  </View>
                  <Text
                    style={[
                      styles.tileLabel,
                      { color: isSelected ? '#FFFFFF' : colors.onBackground },
                    ]}
                    numberOfLines={1}
                  >
                    {item.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          {/* ── Custom note: one slim row, send inline ── */}
          <View
            style={[
              styles.noteRow,
              {
                backgroundColor: isDark ? 'rgba(255, 255, 255, 0.04)' : '#F6F8FD',
                borderColor: isDark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(10, 18, 48, 0.08)',
              },
            ]}
          >
            <TextInput
              style={[styles.noteInput, { color: colors.onBackground }]}
              placeholder={`Type a note to ${partnerName}...`}
              placeholderTextColor={isDark ? 'rgba(255, 255, 255, 0.38)' : 'rgba(10, 18, 48, 0.4)'}
              value={customText}
              onChangeText={setCustomText}
              maxLength={80}
              autoCorrect
              autoCapitalize="sentences"
              returnKeyType="send"
              showSoftInputOnFocus
              onSubmitEditing={handleSendCustomMessage}
            />
            <TouchableOpacity
              onPress={handleSendCustomMessage}
              disabled={!canSend}
              style={[
                styles.noteSendBtn,
                {
                  backgroundColor: canSend
                    ? colors.cobalt
                    : isDark
                    ? 'rgba(255, 255, 255, 0.1)'
                    : 'rgba(10, 18, 48, 0.1)',
                },
              ]}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel="Send custom note"
            >
              <AppIcon
                name="drive"
                size={16}
                color={
                  canSend
                    ? '#FFFFFF'
                    : isDark
                    ? 'rgba(255, 255, 255, 0.4)'
                    : 'rgba(10, 18, 48, 0.4)'
                }
              />
            </TouchableOpacity>
          </View>
        </Animated.View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlayRoot: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 1000,
    elevation: 24,
  },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    justifyContent: 'flex-end',
  },
  backdropDismiss: {
    ...StyleSheet.absoluteFillObject,
  },
  sheetContainer: {
    borderTopLeftRadius: BorderRadius.sheet,
    borderTopRightRadius: BorderRadius.sheet,
    paddingHorizontal: 22,
    paddingTop: 12,
    borderWidth: 1,
    borderBottomWidth: 0,
    maxHeight: '85%',
  },
  handleContainer: {
    alignItems: 'center',
    paddingVertical: 6,
  },
  handle: {
    width: 44,
    height: 4,
    borderRadius: 2,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 4,
    marginBottom: Spacing.md,
  },
  headerTextContainer: {
    flex: 1,
    paddingRight: Spacing.sm,
  },
  title: {
    ...Typography.titleLg,
    fontSize: 19,
    fontWeight: '800',
    letterSpacing: -0.4,
  },
  subtitle: {
    ...Typography.bodySm,
    fontSize: 12,
    marginTop: 2,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    justifyContent: 'space-between',
  },
  tile: {
    width: '48.5%',
    height: 52,
    borderRadius: 14,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    gap: 10,
  },
  tileIconPill: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tileLabel: {
    ...Typography.bodyMd,
    fontSize: 13,
    fontWeight: '700',
    flex: 1,
  },
  noteRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 26,
    borderWidth: 1,
    paddingLeft: 16,
    paddingRight: 6,
    paddingVertical: 6,
    marginTop: Spacing.md,
    gap: 8,
  },
  noteInput: {
    flex: 1,
    ...Typography.bodyMd,
    fontSize: 15,
    minHeight: 36,
    paddingVertical: Platform.OS === 'ios' ? 8 : 6,
  },
  noteSendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
