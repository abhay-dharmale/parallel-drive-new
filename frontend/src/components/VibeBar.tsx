import React, { useState, useCallback, useEffect, useRef } from 'react';
import {
  Animated,
  Easing,
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Modal,
  TextInput,
  Vibration,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Switch,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import {
  useAppSelector,
  useChannel,
  broadcastVibe,
  broadcastMessage,
} from '../context/AppContext';
import {
  playVibeSound,
  categorizeVibe,
  isVibeSoundsEnabled,
  setVibeSoundsEnabled,
} from '../services/soundService';
import { triggerHaptic } from '../services/notificationSettingsService';
import { useNotification } from '../context/NotificationContext';
import { VIBE_EMOJI } from '../utils/vibes';
import AppIcon, { IconName } from './AppIcon';

interface VibeAction {
  emoji: string;
  label: string;
  icon: IconName;
}

const DEFAULT_DRIVE_VIBES: VibeAction[] = [
  { emoji: VIBE_EMOJI.jamming, label: 'Jamming', icon: 'jamming' },
  { emoji: VIBE_EMOJI.lowFuel, label: 'Low fuel', icon: 'low-fuel' },
  { emoji: VIBE_EMOJI.pitStop, label: 'Pit stop', icon: 'pit-stop' },
  { emoji: VIBE_EMOJI.coffee, label: 'Coffee', icon: 'coffee' },
  { emoji: VIBE_EMOJI.foodStop, label: 'Food stop', icon: 'food-stop' },
];

const MORE_DRIVE_VIBES: VibeAction[] = [
  { emoji: VIBE_EMOJI.wave, label: 'Hello', icon: 'hello' },
  { emoji: VIBE_EMOJI.heart, label: 'Love it', icon: 'heart' },
  { emoji: VIBE_EMOJI.laugh, label: 'Laugh', icon: 'laugh' },
  { emoji: VIBE_EMOJI.break, label: 'Break', icon: 'restroom' },
  { emoji: VIBE_EMOJI.almostThere, label: 'Almost there', icon: 'finish-flag' },
  { emoji: VIBE_EMOJI.meetHere, label: 'Meet here', icon: 'meet-here' },
  { emoji: VIBE_EMOJI.headsUp, label: 'Heads up', icon: 'heads-up' },
  { emoji: VIBE_EMOJI.slowDown, label: 'Slow down', icon: 'slow-down' },
];

const ALL_DRIVE_VIBES: VibeAction[] = [...DEFAULT_DRIVE_VIBES, ...MORE_DRIVE_VIBES];

// How far below the screen the vibes sheet starts / ends its travel.
const SHEET_OFFSCREEN_Y = 560;

interface VibeBarProps {
  initialExpanded?: boolean;
}

export default function VibeBar({ initialExpanded = false }: VibeBarProps = {}): React.ReactElement {
  const userSlice = useAppSelector((state) => state.user);
  const partnerConnectedSlice = useAppSelector(
    (state) => state.partner?.isConnected ?? false
  );
  const appState = {
    user: userSlice,
    partner: partnerConnectedSlice ? { isConnected: true } : null,
  };
  const channel = useChannel();
  const { colors, isDark } = useTheme();
  const { notify } = useNotification();

  const insets = useSafeAreaInsets();
  // The More sheet stays mounted through its closing animation and
  // unmounts only once it has slid away.
  const [sheetMounted, setSheetMounted] = useState(initialExpanded);
  const sheetMountedRef = useRef(initialExpanded);
  const sheetClosingRef = useRef(false);
  const backdropOpacity = useRef(new Animated.Value(0)).current;
  const sheetTranslateY = useRef(new Animated.Value(SHEET_OFFSCREEN_Y)).current;
  const tileAnims = useRef(ALL_DRIVE_VIBES.map(() => new Animated.Value(0))).current;
  const [msgModalOpen, setMsgModalOpen] = useState(false);
  const [message, setMessage] = useState('');
  const [soundsEnabled, setSoundsEnabled] = useState(true);
  const msgInputRef = useRef<TextInput | null>(null);
  // PR #34 double-tap protection, same contract as StatusSheet:
  // one send in flight, sheet/modal closes immediately, failure
  // reopens with the custom text preserved.
  const sendingRef = useRef(false);
  const [sending, setSending] = useState(false);

  const userName = appState.user?.displayName || 'Driver';
  const partnerConnected = appState.partner?.isConnected ?? false;

  useEffect(() => {
    isVibeSoundsEnabled().then(setSoundsEnabled);
  }, []);

  const openSheet = useCallback(() => {
    sheetClosingRef.current = false;
    sheetMountedRef.current = true;
    setSheetMounted(true);
    backdropOpacity.stopAnimation();
    sheetTranslateY.stopAnimation();
    tileAnims.forEach((v) => v.setValue(0));
    Animated.timing(backdropOpacity, {
      toValue: 1,
      duration: 220,
      easing: Easing.out(Easing.ease),
      useNativeDriver: true,
    }).start();
    Animated.spring(sheetTranslateY, {
      toValue: 0,
      tension: 110,
      friction: 20,
      useNativeDriver: true,
    }).start();
    Animated.stagger(
      30,
      tileAnims.map((v) =>
        Animated.timing(v, {
          toValue: 1,
          duration: 220,
          easing: Easing.out(Easing.ease),
          useNativeDriver: true,
        })
      )
    ).start();
  }, [backdropOpacity, sheetTranslateY, tileAnims]);

  const closeSheet = useCallback(
    (onClosed?: () => void) => {
      if (!sheetMountedRef.current || sheetClosingRef.current) {
        onClosed?.();
        return;
      }
      sheetClosingRef.current = true;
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
          toValue: SHEET_OFFSCREEN_Y,
          duration: 220,
          easing: Easing.in(Easing.ease),
          useNativeDriver: true,
        }),
      ]).start(({ finished }) => {
        sheetClosingRef.current = false;
        if (finished) {
          sheetMountedRef.current = false;
          setSheetMounted(false);
        }
        onClosed?.();
      });
    },
    [backdropOpacity, sheetTranslateY]
  );

  // Visual-review / preview entry: start expanded, animated in.
  useEffect(() => {
    if (initialExpanded) openSheet();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleToggleSounds = async (value: boolean) => {
    setSoundsEnabled(value);
    await setVibeSoundsEnabled(value);
  };

  const notifySendFailed = useCallback(
    (kind: 'vibe' | 'message') => {
      notify({
        id: `vibe-send-failed-${Date.now()}`,
        title: "Couldn't send",
        message:
          kind === 'message'
            ? "Your message didn't go through — it's still here to resend."
            : "Your vibe didn't go through. Tap to try again.",
        type: 'network',
        priority: 'high',
        duration: 4000,
      });
    },
    [notify]
  );

  const handleSendVibe = useCallback(
    async (emoji: string) => {
      if (sendingRef.current || sheetClosingRef.current) return;
      if (!channel) {
        notifySendFailed('vibe');
        return;
      }
      sendingRef.current = true;
      setSending(true);
      triggerHaptic('light').catch(() => {});
      // No sound on send — receiver-only cue (AppContext handlers).
      const wasSheetOpen = sheetMountedRef.current;
      const sendPromise = (async (): Promise<boolean> => {
        try {
          const result = await broadcastVibe(channel, emoji, userName, undefined, appState.user?.id);
          return result === 'ok';
        } catch {
          return false;
        }
      })();
      closeSheet();
      const ok = await sendPromise;
      sendingRef.current = false;
      setSending(false);
      if (!ok) {
        notifySendFailed('vibe');
        if (wasSheetOpen) openSheet();
      }
    },
    [channel, userName, appState.user?.id, closeSheet, openSheet, notifySendFailed]
  );

  const handleSendMessage = useCallback(async () => {
    if (sendingRef.current || !message.trim()) return;
    if (!channel) {
      notifySendFailed('message');
      return;
    }
    sendingRef.current = true;
    setSending(true);
    triggerHaptic('light').catch(() => {});
    // No sound on send — receiver-only cue (AppContext handlers).
    const text = message.trim();
    const sendPromise = (async (): Promise<boolean> => {
      try {
        const result = await broadcastMessage(channel, text, userName, undefined, appState.user?.id);
        return result === 'ok';
      } catch {
        return false;
      }
    })();
    setMsgModalOpen(false);
    const ok = await sendPromise;
    sendingRef.current = false;
    setSending(false);
    if (ok) {
      setMessage('');
    } else {
      // message untouched: the reopened modal still holds the text.
      notifySendFailed('message');
      setMsgModalOpen(true);
    }
  }, [channel, message, userName, appState.user?.id, notifySendFailed]);

  return (
    <>
      {/* ── Quick Vibe Strip with Visible Labels ──────────── */}
      <View
        style={[
          styles.bar,
          {
            backgroundColor: isDark
              ? colors.surfaceContainerLow
              : colors.surfaceContainerLowest,
            borderTopColor: colors.divider,
          },
        ]}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.vibeScrollContent}
        >
          {DEFAULT_DRIVE_VIBES.map((vibe) => (
            <TouchableOpacity
              key={vibe.emoji}
              onPress={() => handleSendVibe(vibe.emoji)}
              style={[
                styles.vibeBtn,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainer
                    : colors.surfaceContainerLow,
                  borderColor: colors.divider,
                },
              ]}
              disabled={!channel || !partnerConnected}
              accessibilityRole="button"
              accessibilityLabel={`Send ${vibe.label} vibe`}
              activeOpacity={0.7}
            >
              <AppIcon name={vibe.icon} size={24} color={partnerConnected ? colors.cobalt : colors.outline} style={{ marginBottom: 4 }} />
              <Text
                style={[
                  styles.vibeLabel,
                  { color: partnerConnected ? colors.onSurface : colors.outline },
                ]}
                numberOfLines={1}
              >
                {vibe.label}
              </Text>
            </TouchableOpacity>
          ))}

          {/* More Actions Button */}
          <TouchableOpacity
            onPress={openSheet}
            style={[
              styles.moreBtn,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainerHigh
                  : colors.surfaceContainer,
                borderColor: colors.divider,
              },
            ]}
            disabled={!partnerConnected}
            accessibilityRole="button"
            accessibilityLabel="More vibes and options"
            activeOpacity={0.75}
          >
            <AppIcon name="more" size={24} color={colors.primary} style={{ marginBottom: 4 }} />
            <Text style={[styles.moreText, { color: colors.primary }]}>More</Text>
          </TouchableOpacity>
        </ScrollView>
      </View>

      {/* ── More Vibes Bottom Sheet ─────────────────────────── */}
      {sheetMounted && (
        <Modal
          visible={sheetMounted}
          transparent
          animationType="none"
          onRequestClose={() => closeSheet()}
        >
          <View style={styles.sheetRoot}>
            <Animated.View style={[styles.sheetBackdrop, { opacity: backdropOpacity }]}>
              <TouchableOpacity
                style={styles.sheetBackdropTouch}
                activeOpacity={1}
                onPress={() => closeSheet()}
                accessibilityRole="button"
                accessibilityLabel="Close drive vibes"
              />
            </Animated.View>
            <Animated.View
              style={[
                styles.sheet,
                {
                  backgroundColor: colors.surface,
                  borderColor: colors.divider,
                  paddingBottom: Math.max(insets.bottom, Spacing.lg),
                  transform: [{ translateY: sheetTranslateY }],
                },
              ]}
              accessibilityViewIsModal
            >
              <View style={[styles.grabHandle, { backgroundColor: colors.divider }]} />
              <ScrollView showsVerticalScrollIndicator={false} bounces={false}>
                <View style={styles.modalHeader}>
                  <Text style={[styles.modalTitle, { color: colors.onSurface }]}>
                    Drive Vibes & Messages
                  </Text>
                  <TouchableOpacity
                    onPress={() => closeSheet()}
                    style={styles.closeBtn}
                    hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                    accessibilityRole="button"
                    accessibilityLabel="Close vibe menu"
                  >
                    <AppIcon name="close" size={18} color={colors.outline} />
                  </TouchableOpacity>
                </View>

                {/* Sound preference toggle */}
                <View style={[styles.soundRow, { borderBottomColor: colors.divider }]}>
                  <View style={styles.soundLabelGroup}>
                    <Text style={[styles.soundLabel, { color: colors.onSurface }]}>
                      Vibe Audio Feedback
                    </Text>
                  </View>
                  <Switch
                    value={soundsEnabled}
                    onValueChange={handleToggleSounds}
                    trackColor={{ false: colors.surfaceContainerHigh, true: colors.primary }}
                    thumbColor="#FFFFFF"
                    accessibilityLabel="Vibe audio feedback"
                  />
                </View>

                {/* Grid of All Vibes with Labels (staggered in) */}
                <Text style={[styles.sectionHeading, { color: colors.onSurfaceVariant }]}>
                  QUICK VIBES
                </Text>
                <View style={styles.grid}>
                  {ALL_DRIVE_VIBES.map((item, index) => (
                    <Animated.View
                      key={item.emoji}
                      style={[
                        styles.gridTileWrap,
                        {
                          opacity: tileAnims[index],
                          transform: [
                            {
                              translateY: tileAnims[index].interpolate({
                                inputRange: [0, 1],
                                outputRange: [14, 0],
                              }),
                            },
                          ],
                        },
                      ]}
                    >
                      <TouchableOpacity
                        onPress={() => handleSendVibe(item.emoji)}
                        disabled={sending}
                        style={[
                          styles.gridItem,
                          {
                            backgroundColor: isDark
                              ? colors.surfaceContainerHigh
                              : colors.surfaceContainerLow,
                          },
                        ]}
                        activeOpacity={0.7}
                        accessibilityRole="button"
                        accessibilityLabel={`Send ${item.label}`}
                      >
                        <AppIcon name={item.icon} size={26} color={colors.cobalt} style={{ marginBottom: 4 }} />
                        <Text
                          style={[styles.gridLabel, { color: colors.onSurface }]}
                          numberOfLines={1}
                        >
                          {item.label}
                        </Text>
                      </TouchableOpacity>
                    </Animated.View>
                  ))}
                </View>

                {/* Send Custom Short Message */}
                <TouchableOpacity
                  onPress={() => closeSheet(() => setMsgModalOpen(true))}
                  style={[styles.quickMsgBtn, { backgroundColor: colors.primary }]}
                  activeOpacity={0.85}
                  accessibilityRole="button"
                  accessibilityLabel="Open custom short message"
                >
                  <Text style={[styles.quickMsgText, { color: colors.onPrimary }]}>
                    Send Custom Message
                  </Text>
                </TouchableOpacity>
              </ScrollView>
            </Animated.View>
          </View>
        </Modal>
      )}

      {/* ── Custom Message Modal ───────────────────────────── */}
      {msgModalOpen && (
        <Modal
          visible={msgModalOpen}
          transparent
          animationType="fade"
          statusBarTranslucent
          onShow={() => {
            setTimeout(() => msgInputRef.current?.focus(), 180);
          }}
          onRequestClose={() => setMsgModalOpen(false)}
        >
          <KeyboardAvoidingView
            style={styles.modalBackdrop}
            behavior="padding"
          >
            <TouchableOpacity
              style={styles.modalBackdropInner}
              activeOpacity={1}
              onPress={() => setMsgModalOpen(false)}
            >
              <TouchableOpacity
                activeOpacity={1}
                style={[
                  styles.modalCard,
                  {
                    backgroundColor: colors.surface,
                    borderColor: colors.divider,
                  },
                ]}
              >
                <View style={styles.modalHeader}>
                  <Text style={[styles.modalTitle, { color: colors.onSurface }]}>
                    Custom Short Message
                  </Text>
                  <TouchableOpacity
                    onPress={() => setMsgModalOpen(false)}
                    style={styles.closeBtn}
                    accessibilityRole="button"
                    accessibilityLabel="Cancel message"
                  >
                    <AppIcon name="close" size={18} color={colors.outline} />
                  </TouchableOpacity>
                </View>

                <TextInput
                  ref={msgInputRef}
                  style={[
                    styles.textInput,
                    {
                      backgroundColor: colors.inputBg,
                      color: colors.onSurface,
                      borderColor: colors.divider,
                    },
                  ]}
                  placeholder="Type a short driving note..."
                  placeholderTextColor={colors.outline}
                  value={message}
                  onChangeText={setMessage}
                  maxLength={80}
                  returnKeyType="send"
                  onSubmitEditing={handleSendMessage}
                  showSoftInputOnFocus
                  accessibilityLabel="Short message input"
                />

                <View style={styles.msgFooter}>
                  <Text style={[styles.charCount, { color: colors.outline }]}>
                    {message.length}/80
                  </Text>
                  <TouchableOpacity
                    onPress={handleSendMessage}
                    disabled={!message.trim() || sending}
                    style={[
                      styles.sendBtn,
                      {
                        backgroundColor: colors.primary,
                        opacity: message.trim() ? 1 : 0.4,
                      },
                    ]}
                    accessibilityRole="button"
                    accessibilityLabel="Send message"
                  >
                    <Text style={[styles.sendBtnText, { color: colors.onPrimary }]}>
                      Send
                    </Text>
                  </TouchableOpacity>
                </View>
              </TouchableOpacity>
            </TouchableOpacity>
          </KeyboardAvoidingView>
        </Modal>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  bar: {
    borderTopWidth: 1,
    paddingVertical: Spacing.xs,
  },
  vibeScrollContent: {
    paddingHorizontal: Spacing.md,
    gap: Spacing.xs,
    alignItems: 'center',
  },
  vibeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: Spacing.sm,
    height: 44, // Comfortable touch target
    borderRadius: BorderRadius.full,
    borderWidth: 1,
    ...Shadows.subtle,
  },
  vibeEmoji: {
    fontSize: 18,
  },
  vibeLabel: {
    ...Typography.labelSmall,
    fontWeight: '600',
  },
  moreBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: Spacing.md,
    height: 44,
    borderRadius: BorderRadius.full,
    borderWidth: 1,
    ...Shadows.subtle,
  },
  moreIcon: {
    fontSize: 16,
  },
  moreText: {
    ...Typography.labelSmall,
    fontWeight: '700',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: Spacing.md,
  },
  modalBackdropInner: {
    width: '100%',
    justifyContent: 'center',
    alignItems: 'center',
  },
  modalCard: {
    width: '100%',
    maxWidth: 380,
    borderRadius: BorderRadius.xl,
    padding: Spacing.lg,
    borderWidth: 1,
    ...Shadows.ambient,
  },
  sheetRoot: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  sheetBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
  },
  sheetBackdropTouch: {
    flex: 1,
  },
  sheet: {
    maxHeight: '88%',
    borderTopLeftRadius: BorderRadius.xl,
    borderTopRightRadius: BorderRadius.xl,
    borderWidth: 1,
    borderBottomWidth: 0,
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.sm,
    ...Shadows.ambient,
  },
  grabHandle: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: 2,
    marginBottom: Spacing.sm,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.sm,
  },
  modalTitle: {
    ...Typography.titleMedium,
    fontWeight: '700',
  },
  closeBtn: {
    padding: Spacing.xs,
  },
  closeIcon: {
    fontSize: 20,
    fontWeight: '600',
  },
  soundRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: Spacing.sm,
    borderBottomWidth: 1,
    marginBottom: Spacing.sm,
  },
  soundLabelGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
  },
  soundIcon: {
    fontSize: 18,
  },
  soundLabel: {
    ...Typography.bodyMedium,
    fontWeight: '600',
  },
  sectionHeading: {
    ...Typography.labelSmall,
    letterSpacing: 1,
    fontWeight: '700',
    marginBottom: Spacing.xs,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.xs,
    marginBottom: Spacing.md,
  },
  gridTileWrap: {
    width: '31%',
  },
  gridItem: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.md,
    minHeight: 56, // >= 48dp
  },
  gridEmoji: {
    fontSize: 24,
    marginBottom: 2,
  },
  gridLabel: {
    ...Typography.labelSmall,
    fontWeight: '600',
  },
  quickMsgBtn: {
    height: 48,
    borderRadius: BorderRadius.md,
    alignItems: 'center',
    justifyContent: 'center',
    ...Shadows.subtle,
  },
  quickMsgText: {
    ...Typography.labelLarge,
    fontWeight: '700',
  },
  textInput: {
    borderWidth: 1,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.md,
    fontSize: 15,
    minHeight: 52,
    marginBottom: Spacing.xs,
  },
  msgFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: Spacing.xs,
  },
  charCount: {
    ...Typography.bodySmall,
  },
  sendBtn: {
    minHeight: 44,
    paddingHorizontal: Spacing.lg,
    borderRadius: BorderRadius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendBtnText: {
    ...Typography.labelMedium,
    fontWeight: '700',
  },
});
