import React, { useRef, useCallback, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  TextInput,
} from 'react-native';
import BottomSheet, { BottomSheetView, BottomSheetBackdrop } from '@gorhom/bottom-sheet';
import type { BottomSheetBackdropProps } from '@gorhom/bottom-sheet';
import { Colors, Typography, Spacing, BorderRadius } from '../utils/tokens';
import {
  useAppState,
  useChannel,
  broadcastVibe,
  broadcastMessage,
} from '../context/AppContext';

const QUICK_VIBES = ['👋', '❤️', '😂', '🚨', '☕'];
const ALL_VIBES = ['👋', '❤️', '😂', '🚨', '☕', '🎶', '👍'];

export default function VibeBar(): React.ReactElement {
  const appState = useAppState();
  const channel = useChannel();

  const vibeSheetRef = useRef<BottomSheet>(null);
  const msgSheetRef = useRef<BottomSheet>(null);

  const [message, setMessage] = useState('');

  const userName = appState.user?.displayName ?? 'Driver';
  const partnerConnected = appState.partner?.isConnected ?? false;

  const sendVibe = useCallback(
    (emoji: string) => {
      if (!channel) return;
      broadcastVibe(channel, emoji, userName);
      vibeSheetRef.current?.close();
    },
    [channel, userName]
  );

  const sendMessage = useCallback(() => {
    if (!channel || !message.trim()) return;
    broadcastMessage(channel, message.trim(), userName);
    setMessage('');
    msgSheetRef.current?.close();
  }, [channel, message, userName]);

  const renderBackdrop = useCallback(
    (props: BottomSheetBackdropProps) => (
      <BottomSheetBackdrop
        {...props}
        disappearsOnIndex={-1}
        appearsOnIndex={0}
        opacity={0.4}
      />
    ),
    []
  );

  return (
    <>
      {/* ── Fixed bottom vibe bar ─────────────────────────── */}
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
          onPress={() => vibeSheetRef.current?.expand()}
          style={styles.moreBtn}
          disabled={!partnerConnected}
          accessibilityRole="button"
          accessibilityLabel="More vibe options"
        >
          <Text style={styles.moreText}>More</Text>
        </TouchableOpacity>
      </View>

      {/* ── Full vibe sheet ───────────────────────────────── */}
      <BottomSheet
        ref={vibeSheetRef}
        index={-1}
        snapPoints={['40%']}
        enablePanDownToClose
        backdropComponent={renderBackdrop}
        backgroundStyle={styles.sheetBg}
        handleIndicatorStyle={styles.handleIndicator}
      >
        <BottomSheetView style={styles.sheetContent}>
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
            onPress={() => {
              vibeSheetRef.current?.close();
              setTimeout(() => msgSheetRef.current?.expand(), 300);
            }}
            style={styles.msgButton}
          >
            <Text style={styles.msgButtonText}>💬 Send a Message</Text>
          </TouchableOpacity>
        </BottomSheetView>
      </BottomSheet>

      {/* ── Quick message sheet ───────────────────────────── */}
      <BottomSheet
        ref={msgSheetRef}
        index={-1}
        snapPoints={['35%']}
        enablePanDownToClose
        backdropComponent={renderBackdrop}
        backgroundStyle={styles.sheetBg}
        handleIndicatorStyle={styles.handleIndicator}
      >
        <BottomSheetView style={styles.sheetContent}>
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
              style={[styles.sendBtn, !message.trim() && styles.sendBtnDisabled]}
              accessibilityRole="button"
              accessibilityLabel="Send message"
            >
              <Text style={styles.sendBtnText}>Send</Text>
            </TouchableOpacity>
          </View>
        </BottomSheetView>
      </BottomSheet>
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
    borderTopWidth: 1,
    borderTopColor: Colors.surfaceContainer,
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
  sheetBg: { backgroundColor: Colors.background },
  handleIndicator: { backgroundColor: Colors.outlineVariant },
  sheetContent: {
    flex: 1,
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.lg,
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
