import React, { useState, useCallback, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Pressable,
  TextInput,
  Keyboard,
  BackHandler,
  Platform,
  ScrollView,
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

const QUICK_EMOJIS = ['💬', '⚠️', '📍', '⛽', '🛑', '☕', '🎵', '👋', '❤️', '🏁'];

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
  const [selectedEmoji, setSelectedEmoji] = useState('💬');
  const [sentToast, setSentToast] = useState<string | null>(null);
  const insets = useSafeAreaInsets();

  const isMountedRef = useRef(true);
  const fadeAnim = useRef(new Animated.Value(0)).current;
  const textInputRef = useRef<TextInput>(null);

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
      setSelectedEmoji('💬');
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
        broadcastVibe(channel, item.emoji, appState.user?.displayName || 'Driver');
      }

      setSentToast(`${item.emoji} ${item.label} sent!`);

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
      onSendMessage(trimmed, selectedEmoji);
    } else if (channel) {
      broadcastMessage(channel, trimmed, appState.user?.displayName || 'Driver', selectedEmoji);
    }

    setSentToast(`Note sent to ${partnerName}!`);

    setTimeout(() => {
      if (isMountedRef.current) {
        setCustomText('');
        setSentToast(null);
        onClose();
      }
    }, 700);
  }, [customText, selectedEmoji, partnerName, onSendMessage, channel, appState.user?.displayName, onClose]);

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

              {/* Header */}
              <View style={styles.header}>
                <View style={styles.headerTextContainer}>
                  <Text style={[styles.title, { color: colors.onBackground }]}>
                    Status & Quick Vibes
                  </Text>
                  <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
                    {sentToast ? sentToast : `Send 1-tap vibe or note to ${partnerName}`}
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

              {/* Toast banner when sent */}
              {sentToast && (
                <View style={[styles.toastBanner, { backgroundColor: colors.cobalt }]}>
                  <Text style={styles.toastText}>✓ {sentToast}</Text>
                </View>
              )}

              <ScrollView
                showsVerticalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                style={styles.scrollContent}
              >
                {/* ── Section: Custom Message (At top so keyboard never covers input or Send) ── */}
                <View style={styles.sectionHeader}>
                  <Text style={[styles.sectionTitle, { color: colors.onSurfaceVariant }]}>
                    CUSTOM MESSAGE
                  </Text>
                </View>

                {/* Quick Emoji Picker Pills */}
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={styles.emojiRow}
                >
                  {QUICK_EMOJIS.map((emoji) => {
                    const isPicked = selectedEmoji === emoji;
                    return (
                      <TouchableOpacity
                        key={emoji}
                        onPress={() => {
                          setSelectedEmoji(emoji);
                          Haptics.selectionAsync().catch(() => {});
                        }}
                        style={[
                          styles.emojiPill,
                          {
                            backgroundColor: isPicked
                              ? isDark
                                ? 'rgba(77, 116, 255, 0.25)'
                                : 'rgba(27, 70, 245, 0.12)'
                              : isDark
                              ? 'rgba(255, 255, 255, 0.06)'
                              : '#F0F3FA',
                            borderColor: isPicked
                              ? colors.cobalt
                              : 'transparent',
                          },
                        ]}
                        accessibilityRole="button"
                        accessibilityLabel={`Select emoji ${emoji}`}
                      >
                        <Text style={styles.emojiPillText}>{emoji}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>

                {/* Custom Message Input Card */}
                <View
                  style={[
                    styles.inputCard,
                    {
                      backgroundColor: isDark
                        ? 'rgba(255, 255, 255, 0.04)'
                        : '#F6F8FD',
                      borderColor: isDark
                        ? 'rgba(255, 255, 255, 0.1)'
                        : 'rgba(10, 18, 48, 0.08)',
                    },
                  ]}
                >
                  <Pressable
                    onPress={() => textInputRef.current?.focus()}
                    style={styles.inputRow}
                    accessible={false}
                  >
                    <Text style={styles.inputLeadingEmoji}>{selectedEmoji}</Text>
                    <TextInput
                      ref={textInputRef}
                      style={[styles.textInput, { color: colors.onBackground }]}
                      placeholder={`Type a note to ${partnerName}...`}
                      placeholderTextColor={
                        isDark ? 'rgba(255, 255, 255, 0.38)' : 'rgba(10, 18, 48, 0.4)'
                      }
                      value={customText}
                      onChangeText={setCustomText}
                      maxLength={80}
                      autoCorrect
                      autoCapitalize="sentences"
                      returnKeyType="send"
                      showSoftInputOnFocus
                      onSubmitEditing={handleSendCustomMessage}
                    />
                    {customText.length > 0 && (
                      <TouchableOpacity
                        onPress={() => setCustomText('')}
                        style={styles.clearBtn}
                        hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                      >
                        <AppIcon name="close" size={14} color={colors.onSurfaceVariant} />
                      </TouchableOpacity>
                    )}
                  </Pressable>

                  {/* Input Footer: Character Count & Send Button */}
                  <View style={styles.inputFooter}>
                    <Text
                      style={[
                        styles.charCount,
                        { color: colors.onSurfaceVariant },
                      ]}
                    >
                      {customText.length}/80
                    </Text>

                    <TouchableOpacity
                      onPress={handleSendCustomMessage}
                      disabled={!canSend}
                      style={[
                        styles.sendBtn,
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
                      <Text
                        style={[
                          styles.sendBtnText,
                          {
                            color: canSend
                              ? '#FFFFFF'
                              : isDark
                              ? 'rgba(255, 255, 255, 0.4)'
                              : 'rgba(10, 18, 48, 0.4)',
                          },
                        ]}
                      >
                        Send Note
                      </Text>
                      <AppIcon
                        name="drive"
                        size={15}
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
                </View>

                {/* ── Section: Quick Vibes ──────────────────────────────── */}
                <View style={[styles.sectionHeader, { marginTop: Spacing.xs }]}>
                  <Text style={[styles.sectionTitle, { color: colors.onSurfaceVariant }]}>
                    QUICK VIBES
                  </Text>
                </View>

                <View style={styles.grid}>
                  {STATUS_TILES.map((item) => {
                    const isSelected = selectedId === item.id;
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
                        <View style={styles.tileLeft}>
                          <Text style={styles.tileEmoji}>{item.emoji}</Text>
                          <Text
                            style={[
                              styles.tileLabel,
                              {
                                color: isSelected ? '#FFFFFF' : colors.onBackground,
                              },
                            ]}
                            numberOfLines={1}
                          >
                            {item.label}
                          </Text>
                        </View>
                        <AppIcon
                          name={item.icon}
                          size={18}
                          color={isSelected ? '#FFFFFF' : colors.cobalt}
                        />
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </ScrollView>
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
    marginBottom: Spacing.sm,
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
  toastBanner: {
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRadius: 10,
    alignSelf: 'center',
    marginBottom: Spacing.sm,
  },
  toastText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
  },
  scrollContent: {
    flexGrow: 0,
  },
  sectionHeader: {
    marginBottom: 8,
  },
  sectionTitle: {
    ...Typography.labelMd,
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1.0,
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
    justifyContent: 'space-between',
    borderWidth: 1,
  },
  tileLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    gap: 8,
    marginRight: 4,
  },
  tileEmoji: {
    fontSize: 18,
  },
  tileLabel: {
    ...Typography.bodyMd,
    fontSize: 13,
    fontWeight: '700',
    flex: 1,
  },
  emojiRow: {
    flexDirection: 'row',
    gap: 8,
    paddingVertical: 4,
    marginBottom: Spacing.sm,
  },
  emojiPill: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
  },
  emojiPillText: {
    fontSize: 20,
  },
  inputCard: {
    borderRadius: 18,
    borderWidth: 1,
    padding: Spacing.md,
    marginBottom: Spacing.md,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 48,
  },
  inputLeadingEmoji: {
    fontSize: 22,
  },
  textInput: {
    flex: 1,
    ...Typography.bodyMd,
    fontSize: 15,
    minHeight: 48,
    paddingVertical: Platform.OS === 'ios' ? 10 : 8,
  },
  clearBtn: {
    padding: 4,
  },
  inputFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: Spacing.sm,
    paddingTop: Spacing.xs,
  },
  charCount: {
    ...Typography.labelMd,
    fontSize: 11,
  },
  sendBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 20,
  },
  sendBtnText: {
    ...Typography.labelMd,
    fontWeight: '700',
    fontSize: 13,
  },
});
