import React, { useState, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Modal,
  TextInput,
  Vibration,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import {
  useAppState,
  useChannel,
  broadcastVibe,
  broadcastMessage,
} from '../context/AppContext';

const QUICK_VIBES = ['👋', '❤️', '😂', '🚨', '☕'];
const MORE_VIBES = ['🎶', '👍', '🔥', '👀', '🎉', '⚡'];

export default function VibeBar(): React.ReactElement {
  const appState = useAppState();
  const channel = useChannel();
  const { colors, isDark } = useTheme();

  const [moreModalOpen, setMoreModalOpen] = useState(false);
  const [msgModalOpen, setMsgModalOpen] = useState(false);
  const [message, setMessage] = useState('');

  const userName = appState.user?.displayName || 'Driver';
  const partnerConnected = appState.partner?.isConnected ?? false;

  const handleSendVibe = useCallback(
    (emoji: string) => {
      if (!channel) return;
      try {
        Vibration.vibrate(30);
      } catch {
        // Safe vibration fallback
      }
      broadcastVibe(channel, emoji, userName);
      setMoreModalOpen(false);
    },
    [channel, userName]
  );

  const handleSendMessage = useCallback(() => {
    if (!channel || !message.trim()) return;
    try {
      Vibration.vibrate(20);
    } catch {
      // Safe fallback
    }
    broadcastMessage(channel, message.trim(), userName);
    setMessage('');
    setMsgModalOpen(false);
  }, [channel, message, userName]);

  return (
    <>
      {/* ── Quick Vibe Strip ──────────────────────────────── */}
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
        <View style={styles.vibeList}>
          {QUICK_VIBES.map((emoji) => (
            <TouchableOpacity
              key={emoji}
              onPress={() => handleSendVibe(emoji)}
              style={[
                styles.vibeBtn,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainer
                    : colors.surfaceContainerLow,
                },
              ]}
              disabled={!channel || !partnerConnected}
              accessibilityRole="button"
              accessibilityLabel={`Send ${emoji} vibe`}
              activeOpacity={0.7}
              hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
            >
              <Text style={styles.vibeEmoji}>{emoji}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <TouchableOpacity
          onPress={() => setMoreModalOpen(true)}
          style={[
            styles.moreBtn,
            {
              backgroundColor: isDark
                ? colors.surfaceContainerHigh
                : colors.surfaceContainer,
            },
          ]}
          disabled={!partnerConnected}
          accessibilityRole="button"
          accessibilityLabel="More vibes and quick message"
          activeOpacity={0.75}
        >
          <Text style={[styles.moreText, { color: colors.primary }]}>More</Text>
        </TouchableOpacity>
      </View>

      {/* ── More Vibes Modal (mounted ONLY when open) ───────── */}
      {moreModalOpen && (
        <Modal
          visible={moreModalOpen}
          transparent
          animationType="fade"
          onRequestClose={() => setMoreModalOpen(false)}
        >
          <TouchableOpacity
            style={styles.modalBackdrop}
            activeOpacity={1}
            onPress={() => setMoreModalOpen(false)}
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
                  Send a Vibe
                </Text>
                <TouchableOpacity
                  onPress={() => setMoreModalOpen(false)}
                  style={styles.closeBtn}
                  hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
                  accessibilityRole="button"
                  accessibilityLabel="Close vibe menu"
                >
                  <Text style={[styles.closeIcon, { color: colors.outline }]}>✕</Text>
                </TouchableOpacity>
              </View>

              <View style={styles.grid}>
                {[...QUICK_VIBES, ...MORE_VIBES].map((emoji) => (
                  <TouchableOpacity
                    key={emoji}
                    onPress={() => handleSendVibe(emoji)}
                    style={[
                      styles.bigVibeBtn,
                      {
                        backgroundColor: isDark
                          ? colors.surfaceContainerHigh
                          : colors.surfaceContainerLow,
                      },
                    ]}
                    activeOpacity={0.7}
                    accessibilityRole="button"
                    accessibilityLabel={`Send ${emoji}`}
                  >
                    <Text style={styles.bigVibeEmoji}>{emoji}</Text>
                  </TouchableOpacity>
                ))}
              </View>

              <TouchableOpacity
                onPress={() => {
                  setMoreModalOpen(false);
                  setTimeout(() => setMsgModalOpen(true), 150);
                }}
                style={[
                  styles.quickMsgBtn,
                  {
                    backgroundColor: colors.primary,
                  },
                ]}
                activeOpacity={0.85}
                accessibilityRole="button"
                accessibilityLabel="Open quick message"
              >
                <Text style={[styles.quickMsgText, { color: colors.onPrimary }]}>
                  💬 Send Quick Message
                </Text>
              </TouchableOpacity>
            </TouchableOpacity>
          </TouchableOpacity>
        </Modal>
      )}

      {/* ── Quick Message Modal (mounted ONLY when open) ─────── */}
      {msgModalOpen && (
        <Modal
          visible={msgModalOpen}
          transparent
          animationType="fade"
          onRequestClose={() => setMsgModalOpen(false)}
        >
          <KeyboardAvoidingView
            style={styles.modalBackdrop}
            behavior={Platform.OS === 'ios' ? 'padding' : undefined}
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
                    Quick Message
                  </Text>
                  <TouchableOpacity
                    onPress={() => setMsgModalOpen(false)}
                    style={styles.closeBtn}
                    accessibilityRole="button"
                    accessibilityLabel="Cancel message"
                  >
                    <Text style={[styles.closeIcon, { color: colors.outline }]}>✕</Text>
                  </TouchableOpacity>
                </View>

                <TextInput
                  style={[
                    styles.textInput,
                    {
                      backgroundColor: colors.inputBg,
                      color: colors.onSurface,
                      borderColor: colors.divider,
                    },
                  ]}
                  placeholder="Type a short message..."
                  placeholderTextColor={colors.outline}
                  value={message}
                  onChangeText={setMessage}
                  maxLength={100}
                  returnKeyType="send"
                  onSubmitEditing={handleSendMessage}
                  autoFocus
                  accessibilityLabel="Quick message text input"
                />

                <View style={styles.msgFooter}>
                  <Text style={[styles.charCount, { color: colors.outline }]}>
                    {message.length}/100
                  </Text>
                  <TouchableOpacity
                    onPress={handleSendMessage}
                    disabled={!message.trim()}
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
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm + 2,
    borderTopWidth: 1,
  },
  vibeList: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  vibeBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  vibeEmoji: {
    fontSize: 22,
  },
  moreBtn: {
    paddingHorizontal: Spacing.md + 2,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full,
    minHeight: 40,
    justifyContent: 'center',
    alignItems: 'center',
  },
  moreText: {
    ...Typography.labelLg,
    fontWeight: '700',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: Spacing.xl,
  },
  modalBackdropInner: {
    width: '100%',
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalCard: {
    width: '100%',
    maxWidth: 380,
    borderRadius: BorderRadius.xl,
    padding: Spacing.xl,
    borderWidth: 1,
    ...Shadows.card,
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: Spacing.lg,
  },
  modalTitle: {
    ...Typography.titleLg,
    fontWeight: '700',
  },
  closeBtn: {
    padding: Spacing.xs,
  },
  closeIcon: {
    fontSize: 16,
    fontWeight: '700',
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.md,
    justifyContent: 'center',
    marginBottom: Spacing.xl,
  },
  bigVibeBtn: {
    width: 52,
    height: 52,
    borderRadius: BorderRadius.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  bigVibeEmoji: {
    fontSize: 26,
  },
  quickMsgBtn: {
    paddingVertical: Spacing.md,
    borderRadius: BorderRadius.lg,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickMsgText: {
    ...Typography.labelLg,
    fontWeight: '700',
  },
  textInput: {
    ...Typography.bodyLg,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    borderWidth: 1,
    marginBottom: Spacing.md,
  },
  msgFooter: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  charCount: {
    ...Typography.bodySm,
  },
  sendBtn: {
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.sm + 2,
    borderRadius: BorderRadius.full,
    minWidth: 80,
    alignItems: 'center',
  },
  sendBtnText: {
    ...Typography.labelLg,
    fontWeight: '700',
  },
});
