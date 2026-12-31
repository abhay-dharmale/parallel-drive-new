import React, { useState, useCallback, useEffect, useRef } from 'react';
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
  TouchableOpacity,
  TextInput,
  Keyboard,
  BackHandler,
  Platform,
  Animated,
  Easing,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Haptics from 'expo-haptics';
import { Spacing, BorderRadius, Typography } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import { useChannel, useAppSelector, broadcastVibe, broadcastMessage } from '../context/AppContext';
import { useNotification } from '../context/NotificationContext';
import { useKeyboardHeight } from '../utils/useKeyboardHeight';
import { VIBE_EMOJI } from '../utils/vibes';
import { participantColor } from '../utils/participants';

import AppIcon, { IconName } from './AppIcon';

export interface StatusItem {
  id: string;
  label: string;
  icon: IconName;
  emoji: string;
}

export const STATUS_TILES: StatusItem[] = [
  { id: 'jamming', label: 'Jamming', icon: 'jamming', emoji: VIBE_EMOJI.jamming },
  { id: 'low_fuel', label: 'Low Fuel', icon: 'low-fuel', emoji: VIBE_EMOJI.lowFuel },
  { id: 'pit_stop', label: 'Pit Stop', icon: 'pit-stop', emoji: VIBE_EMOJI.pitStop },
  { id: 'coffee', label: 'Coffee', icon: 'coffee', emoji: VIBE_EMOJI.coffee },
  { id: 'food_stop', label: 'Food Stop', icon: 'food-stop', emoji: VIBE_EMOJI.foodStop },
  { id: 'need_break', label: 'Need Break', icon: 'need-break', emoji: VIBE_EMOJI.needBreak },
  { id: 'wave', label: 'Wave', icon: 'hello', emoji: VIBE_EMOJI.wave },
  { id: 'heart', label: 'Love It', icon: 'heart', emoji: VIBE_EMOJI.heart },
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

export interface VibeTarget {
  userId: string;
  displayName: string;
  colorIndex: number;
}

interface Props {
  visible: boolean;
  onClose: () => void;
  /** Other group members. With more than one, a target picker
   *  shows (default Everyone); with one, Everyone is that driver. */
  targets?: VibeTarget[];
  /** Reopen after a failed send (PR #34). Without it a failure only
   *  toasts; the drive screen passes its open setter. */
  onReopen?: () => void;
  partnerName?: string;
  /** First partner: always mint, here as on the map. */
  partnerId?: string | null;
  initialSelectedId?: string;
  /** Resolve true when the broadcast was accepted. The sheet closes
   *  immediately on tap and reopens + toasts if this resolves false. */
  onSendVibe?: (
    emoji: string,
    label: string,
    targetUserId?: string | null
  ) => Promise<boolean> | boolean;
  onSendMessage?: (
    message: string,
    emoji?: string,
    targetUserId?: string | null
  ) => Promise<boolean> | boolean;
}

// How far below the screen the sheet starts / ends its travel when
// its measured height is not known yet (same travel as VibeBar).
const SHEET_OFFSCREEN_Y = 560;

// 36dp chip + 4dp each side = 44dp; rows sit 8dp apart, so the
// touch areas meet without overlapping.
const TARGET_CHIP_SLOP = { top: 4, bottom: 4, left: 0, right: 0 };

export default function StatusSheet({
  visible,
  onClose,
  onReopen,
  targets,
  partnerName = 'Partner',
  partnerId,
  initialSelectedId,
  onSendVibe,
  onSendMessage,
}: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const channel = useChannel();
  const userSlice = useAppSelector((state) => state.user);
  const appState = { user: userSlice };
  const { notify } = useNotification();
  const { keyboardHeight } = useKeyboardHeight();

  const [selectedId, setSelectedId] = useState<string | null>(initialSelectedId ?? null);
  // Vibe target: null = Everyone (the default, reset on each open
  // so a one-off targeted vibe never silently sticks).
  const [targetUserId, setTargetUserId] = useState<string | null>(null);
  // A failed send reopens the sheet on the SAME target: falling
  // back to Everyone would turn a private note into a broadcast.
  const retryTargetRef = useRef<string | null>(null);
  const targetName =
    targets?.find((t) => t.userId === targetUserId)?.displayName ?? null;

  useEffect(() => {
    if (
      targetUserId !== null &&
      (!targets || targets.length <= 1 || !targets.some((t) => t.userId === targetUserId))
    ) {
      setTargetUserId(null);
    }
  }, [targets, targetUserId]);
  const [customText, setCustomText] = useState('');
  // A send is in flight: tiles/send disable and repeat taps are
  // ignored (double-tap protection). The ref guards synchronously,
  // before React re-renders the disabled state.
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  // Mounted through the slide-down, unmounted once it lands — the
  // parent flips `visible` immediately, the sheet animates itself out.
  const [rendered, setRendered] = useState(visible);
  const insets = useSafeAreaInsets();

  const isMountedRef = useRef(true);
  const backdropOpacity = useRef(new Animated.Value(0)).current;
  const sheetTranslateY = useRef(new Animated.Value(SHEET_OFFSCREEN_Y)).current;
  const sheetHeightRef = useRef(0);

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

  // Slide in on open, slide down on close, unmount only once the
  // exit lands. PR #34: this replaces the old flow where a send
  // waited showing a subtitle confirmation and then vanished
  // instantly (no exit animation at all). Confirmation is now the
  // drive screen's existing "You" vibe overlay, revealed as the
  // sheet slides away.
  useEffect(() => {
    if (visible) {
      setRendered(true);
      setSelectedId(initialSelectedId ?? null);
      setTargetUserId(retryTargetRef.current);
      retryTargetRef.current = null;
      // customText is deliberately NOT reset here: a draft survives
      // close/reopen. Send clears it first (overlay spot fix) and
      // restores it if the send fails.
      backdropOpacity.stopAnimation();
      sheetTranslateY.stopAnimation();
      Animated.timing(backdropOpacity, {
        toValue: 1,
        duration: 200,
        easing: Easing.out(Easing.ease),
        useNativeDriver: true,
      }).start();
      Animated.spring(sheetTranslateY, {
        toValue: 0,
        tension: 110,
        friction: 20,
        useNativeDriver: true,
      }).start();
    } else {
      backdropOpacity.stopAnimation();
      sheetTranslateY.stopAnimation();
      Animated.parallel([
        Animated.timing(backdropOpacity, {
          toValue: 0,
          duration: 200,
          easing: Easing.in(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(sheetTranslateY, {
          toValue:
            sheetHeightRef.current > 0
              ? sheetHeightRef.current + insets.bottom + 24
              : SHEET_OFFSCREEN_Y,
          duration: 240,
          easing: Easing.in(Easing.cubic),
          useNativeDriver: true,
        }),
      ]).start(({ finished }) => {
        if (finished && isMountedRef.current) setRendered(false);
      });
    }
    // initialSelectedId/insets are read for the open/close animation
    // only; re-running on their change would restart it mid-flight.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, backdropOpacity, sheetTranslateY]);

  const notifySendFailed = useCallback(
    (kind: 'vibe' | 'note') => {
      notify({
        id: `vibe-send-failed-${Date.now()}`,
        title: "Couldn't send",
        message:
          kind === 'note'
            ? "Your note wasn't sent. It's still here to resend."
            : "Your vibe wasn't sent. Tap to try again.",
        type: 'network',
        priority: 'high',
        duration: 4000,
      });
    },
    [notify]
  );

  // Handle 1-tap quick vibe selection: close IMMEDIATELY (the send
  // runs in the background), reopen + error toast if it failed.
  const handleSelectStatus = useCallback(
    async (item: StatusItem) => {
      if (sendingRef.current) return;
      sendingRef.current = true;
      setSending(true);
      setSelectedId(item.id);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      // No sound on SEND: the vibe cue is for the receiving device only
      // (played in AppContext's vibe handlers). The sender keeps haptic
      // feedback. Previously the cue played here AND in the screen's send
      // handler AND in the overlay — up to 3 plays per sent vibe.
      Keyboard.dismiss();
      const sendPromise = (async (): Promise<boolean> => {
        try {
          if (onSendVibe) {
            return await onSendVibe(item.emoji, item.label, targetUserId);
          }
          if (!channel) return false;
          const result = await broadcastVibe(channel, item.emoji, appState.user?.displayName || 'Driver', undefined, appState.user?.id, targetUserId);
          return result === 'ok';
        } catch {
          return false;
        }
      })();
      onClose();
      const ok = await sendPromise;
      sendingRef.current = false;
      if (!isMountedRef.current) return;
      setSending(false);
      if (!ok) {
        notifySendFailed('vibe');
        retryTargetRef.current = targetUserId;
        onReopen?.();
      }
    },
    [channel, appState.user?.displayName, appState.user?.id, onSendVibe, onClose, onReopen, notifySendFailed, targetUserId]
  );

  // Handle sending custom text message: close the sheet and clear
  // the box FIRST, then send — so the message lands in the exact
  // vibe-overlay spot (same pill/animation as every vibe), not
  // visually stuck to the vibe box/sheet while it slides away.
  // On failure the text is restored and the sheet reopens.
  const handleSendCustomMessage = useCallback(async () => {
    const trimmed = customText.trim();
    if (!trimmed || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setCustomText('');
    Keyboard.dismiss();
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
    // No sound on send — receiver-only cue (see handleSelectStatus).
    onClose();
    let ok = false;
    try {
      if (onSendMessage) {
        ok = await onSendMessage(trimmed, NOTE_EMOJI, targetUserId);
      } else if (channel) {
        const result = await broadcastMessage(channel, trimmed, appState.user?.displayName || 'Driver', NOTE_EMOJI, appState.user?.id, targetUserId);
        ok = result === 'ok';
      }
    } catch {
      ok = false;
    }
    sendingRef.current = false;
    if (!isMountedRef.current) return;
    setSending(false);
    if (!ok) {
      setCustomText(trimmed);
      notifySendFailed('note');
      retryTargetRef.current = targetUserId;
      onReopen?.();
    }
  }, [customText, onSendMessage, channel, appState.user?.displayName, appState.user?.id, onClose, onReopen, notifySendFailed, targetUserId]);

  const canSend = customText.trim().length > 0 && !sending;

  if (!rendered) return <></>;

  return (
    // pointerEvents off while sliding down: no tile taps mid-exit.
    <View style={styles.overlayRoot} pointerEvents={visible ? 'box-none' : 'none'}>
      {/* Keyboard handling is measured, not assumed: the shipped build is
          edge-to-edge (Expo SDK 55 default), where adjustResize never
          resizes the window, and RN's KeyboardAvoidingView with no Android
          behavior renders as a plain View — the sheet previously had NO
          working lift and the keyboard covered/jumped it. Instead we pad
          the bottom-anchored backdrop by the actual IME height from
          useKeyboardHeight: one mechanism, exact height, both platforms. */}
      <View style={[styles.backdrop, { paddingBottom: keyboardHeight }]}>
        <Animated.View
          style={[styles.backdropDim, { opacity: backdropOpacity }]}
          pointerEvents="none"
        />
        <TouchableOpacity
          style={styles.backdropDismiss}
          activeOpacity={1}
          onPress={() => {
            Keyboard.dismiss();
            onClose();
          }}
          accessibilityRole="button"
          accessibilityLabel="Close vibe sheet"
        />
        <Animated.View
          onLayout={(e) => {
            sheetHeightRef.current = e.nativeEvent.layout.height;
          }}
          style={[
            styles.sheetContainer,
            {
              transform: [{ translateY: sheetTranslateY }],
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

          {/* Header (send confirmation is the drive screen overlay) */}
          <View style={styles.header}>
            <View style={styles.headerTextContainer}>
              <Text style={[styles.title, { color: colors.onBackground }]}>Send a vibe</Text>
              <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
                {targets && targets.length > 1
                  ? targetName
                    ? `To ${targetName} only`
                    : 'To everyone in this drive'
                  : `To ${partnerName}`}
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

          {/* Scrolls when a group's chips and the tiles are taller than the
              space above the keyboard; the note row below never moves. */}
          <ScrollView
            style={styles.sheetBody}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
          {/* ── Target picker (group only; default Everyone) ── */}
          {targets && targets.length > 1 ? (
            <View style={styles.targetRow}>
              <TouchableOpacity
                onPress={() => setTargetUserId(null)}
                hitSlop={TARGET_CHIP_SLOP}
                style={[
                  styles.targetChip,
                  {
                    backgroundColor:
                      targetUserId === null
                        ? colors.cobaltFill
                        : isDark
                          ? 'rgba(255, 255, 255, 0.06)'
                          : '#F4F6FC',
                    borderColor:
                      targetUserId === null ? colors.cobaltFill : colors.divider,
                  },
                ]}
                accessibilityRole="button"
                accessibilityState={{ selected: targetUserId === null }}
                accessibilityLabel="Send to everyone"
              >
                <Text
                  style={[
                    styles.targetChipText,
                    {
                      color:
                        targetUserId === null ? '#FFFFFF' : colors.onBackground,
                    },
                  ]}
                >
                  Everyone
                </Text>
              </TouchableOpacity>
              {targets.map((target) => {
                const selected = targetUserId === target.userId;
                const color = participantColor(target, {
                  isLegacyPartner: target.userId === partnerId,
                  isDark,
                });
                return (
                  <TouchableOpacity
                    key={target.userId}
                    onPress={() => setTargetUserId(target.userId)}
                    hitSlop={TARGET_CHIP_SLOP}
                    style={[
                      styles.targetChip,
                      {
                        backgroundColor: selected
                          ? colors.cobaltFill
                          : isDark
                            ? 'rgba(255, 255, 255, 0.06)'
                            : '#F4F6FC',
                        borderColor: selected ? colors.cobaltFill : colors.divider,
                      },
                    ]}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityLabel={`Send only to ${target.displayName}`}
                  >
                    <View
                      style={[styles.targetDot, { backgroundColor: color }]}
                    />
                    <Text
                      style={[
                        styles.targetChipText,
                        {
                          color: selected ? '#FFFFFF' : colors.onBackground,
                        },
                      ]}
                      numberOfLines={1}
                    >
                      {target.displayName}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          ) : null}

          {/* ── Quick Vibes (first — the 1-tap path is the point) ── */}
          <View style={styles.grid}>
            {STATUS_TILES.map((item) => {
              const isSelected = selectedId === item.id;
              const tint = VIBE_TINTS[item.id];
              return (
                <TouchableOpacity
                  key={item.id}
                  onPress={() => handleSelectStatus(item)}
                  disabled={sending}
                  activeOpacity={0.75}
                  style={[
                    styles.tile,
                    {
                      backgroundColor: isSelected
                        ? colors.cobaltFill
                        : isDark
                        ? 'rgba(255, 255, 255, 0.05)'
                        : '#F4F6FC',
                      borderColor: isSelected
                        ? colors.cobaltFill
                        : isDark
                        ? 'rgba(255, 255, 255, 0.08)'
                        : 'rgba(10, 18, 48, 0.08)',
                    },
                  ]}
                  accessibilityRole="button"
                  accessibilityState={{ disabled: sending, selected: isSelected }}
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

          </ScrollView>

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
              placeholder={`Type a note to ${targetName ?? (targets && targets.length > 1 ? 'everyone' : partnerName)}...`}
              placeholderTextColor={isDark ? 'rgba(255, 255, 255, 0.38)' : 'rgba(10, 18, 48, 0.4)'}
              value={customText}
              onChangeText={setCustomText}
              maxLength={80}
              autoCorrect
              autoCapitalize="sentences"
              returnKeyType="send"
              showSoftInputOnFocus
              editable={!sending}
              onSubmitEditing={handleSendCustomMessage}
            />
            <TouchableOpacity
              onPress={handleSendCustomMessage}
              disabled={!canSend}
              hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
              style={[
                styles.noteSendBtn,
                {
                  backgroundColor: canSend
                    ? colors.cobaltFill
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
    justifyContent: 'flex-end',
  },
  backdropDim: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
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
  sheetBody: {
    flexGrow: 0,
    flexShrink: 1,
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
  targetRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: Spacing.md,
  },
  targetChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 36,
    maxWidth: '100%',
    paddingHorizontal: 12,
    borderRadius: 18,
    borderWidth: 1,
  },
  targetDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  targetChipText: {
    flexShrink: 1,
    ...Typography.bodySm,
    fontSize: 13,
    fontWeight: '700',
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
