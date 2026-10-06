import React, { useCallback, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  TextInput,
  Modal,
  Pressable,
} from 'react-native';
import { Colors, Typography, Spacing, BorderRadius } from '../utils/tokens';
import {
  useAppState,
  useChannel,
  broadcastVibe,
  broadcastMessage,
} from '../context/AppContext';

const QUICK_VIBES = ['👋', '❤️', '😂', '🚨', '☕'];
const ALL_VIBES = ['👋', '❤️', '😂', '🚨', '☕', '🎶', '👍', '🔥', '👀', '🎉', '⚡'];

export default function VibeBar(): React.ReactElement {
  const appState = useAppState();
  const channel = useChannel();

  const [showMore, setShowMore] = useState(false);
  const [showMessage, setShowMessage] = useState(false);
  const [message, setMessage] = useState('');

  const userName = appState.user?.displayName ?? 'Driver';
  const partnerConnected = appState.partner?.isConnected ?? false;

  const closeOverlays = useCallback(() => {
    setShowMore(false);
    setShowMessage(false);
  }, []);

  const sendVibe = useCallback(
    (emoji: string) => {
      if (!channel || !partnerConnected) return;
      broadcastVibe(channel, emoji, userName);
      closeOverlays();
    },
    [channel, partnerConnected, userName, closeOverlays]
  );

  const openMessage = useCallback(() => {
    setShowMore(false);
    setShowMessage(true);
  }, []);

  const sendMessage = useCallback(() => {
    const trimmed = message.trim();
    if (!channel || !partnerConnected || !trimmed) return;
    broadcastMessage(channel, trimmed, userName);
    setMessage('');
    setShowMessage(false);
  }, [channel, partnerConnected, message, userName]);

  return (
    <>
      <View style={styles.bar}>
        {QUICK_VIBES.map((emoji) => (
          <TouchableOpacity
            key={emoji}
            onPress={() => sendVibe(emoji)}
            style={styles.vibeBtn}
            disabled={!channel || !partnerConnected}
            accessibilityRole="button"
            accessibilityLabel={`Send ${emoji} vibe`}
            hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
          >
            <Text style={styles.vibeEmoji}>{emoji}</Text>
          </TouchableOpacity>
        ))}

        <TouchableOpacity
          onPress={() => setShowMore(true)}
          style={styles.moreBtn}
          disabled={!partnerConnected}
          accessibilityRole="button"
          accessibilityLabel="More vibe options"
        >
          <Text style={styles.moreText}>More</Text>
        </TouchableOpacity>
      </View>

      {showMore && (
        <Modal
          transparent
          visible
          animationType="slide"
          onRequestClose={() => setShowMore(false)}
        >
          <View style={styles.modalRoot}>
            <Pressable style={styles.backdrop} onPress={() => setShowMore(false)} />
            <View style={styles.sheet}>
              <View style={styles.handle} />
              <Text style={styles.sheetTitle}>Send a Vibe</Text>

              <View style={styles.allVibesGrid}>
                {ALL_VIBES.map((emoji) => (
                  <TouchableOpacity
                    key={emoji}
                    onPress={() => sendVibe(emoji)}
                    style={styles.vibeBigBtn}
                    accessibilityRole="button"
                    accessibilityLabel={`Send ${emoji}`}
                  >
                    <Text style={styles.vibeBigEmoji}>{emoji}</Text>
                  </TouchableOpacity>
                ))}
              </View>

              <TouchableOpacity
                onPress={openMessage}
                style={styles.msgButton}
                accessibilityRole="button"
                accessibilityLabel="Send a quick message"
              >
                <Text style={styles.msgButtonText}>💬 Send a Message</Text>
              </TouchableOpacity>
            </View>
          </View>
        </Modal>
      )}

      {showMessage && (
        <Modal
          transparent
          visible
          animationType="slide"
          onRequestClose={() => setShowMessage(false)}
        >
          <View style={styles.modalRoot}>
            <Pressable style={styles.backdrop} onPress={() => setShowMessage(false)} />
            <View style={styles.sheet}>
              <View style={styles.handle} />
              <Text style={styles.sheetTitle}>Quick Message</Text>

              <TextInput
                style={styles.msgInput}
                placeholder="Type something..."
                placeholderTextColor={Colors.outline}
                value={message}
                onChangeText={setMessage}
                maxLength={100}
                returnKeyType="send"
                onSubmitEditing={sendMessage}
                autoFocus
                accessibilityLabel="Type a quick message"
              />

              <View style={styles.msgRow}>
                <Text style={styles.msgCharCount}>{message.length}/100</Text>
                <TouchableOpacity
                  onPress={sendMessage}
                  disabled={!message.trim()}
                  style={[
                    styles.sendBtn,
                    !message.trim() && styles.sendBtnDisabled,
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="Send message"
                >
                  <Text style={styles.sendBtnText}>Send</Text>
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Modal>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    backgroundColor: Colors.surfaceContainerLow,
  },
  vibeBtn: {
    padding: Spacing.sm,
    borderRadius: BorderRadius.full,
  },
  vibeEmoji: { fontSize: 24 },
  moreBtn: {
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    backgroundColor: Colors.surfaceContainer,
    borderRadius: BorderRadius.full,
  },
  moreText: { ...Typography.labelMd, color: Colors.primary },
  modalRoot: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  sheet: {
    backgroundColor: Colors.background,
    borderTopLeftRadius: BorderRadius.xl,
    borderTopRightRadius: BorderRadius.xl,
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.xxl,
  },
  handle: {
    alignSelf: 'center',
    width: 44,
    height: 4,
    borderRadius: 2,
    backgroundColor: Colors.outlineVariant,
    marginBottom: Spacing.lg,
  },
  sheetTitle: {
    ...Typography.titleLg,
    color: Colors.onSurface,
    marginBottom: Spacing.lg,
  },
  allVibesGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: Spacing.md,
    marginBottom: Spacing.lg,
  },
  vibeBigBtn: {
    width: 56,
    height: 56,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: Colors.surfaceContainerLow,
    borderRadius: BorderRadius.lg,
  },
  vibeBigEmoji: { fontSize: 28 },
  msgButton: {
    alignItems: 'center',
    paddingVertical: Spacing.md,
    backgroundColor: Colors.surfaceContainerHigh,
    borderRadius: BorderRadius.lg,
  },
  msgButtonText: { ...Typography.labelLg, color: Colors.primary },
  msgInput: {
    ...Typography.bodyLg,
    color: Colors.onSurface,
    backgroundColor: Colors.surfaceContainerLow,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    marginBottom: Spacing.md,
  },
  msgRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  msgCharCount: { ...Typography.labelMd, color: Colors.outline },
  sendBtn: {
    backgroundColor: Colors.primaryContainer,
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full,
  },
  sendBtnDisabled: { opacity: 0.4 },
  sendBtnText: { ...Typography.labelLg, color: Colors.onPrimary },
});
