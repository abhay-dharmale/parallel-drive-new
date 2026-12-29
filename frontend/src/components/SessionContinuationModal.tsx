import React from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Modal,
} from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import AppIcon from './AppIcon';

interface SessionContinuationModalProps {
  visible: boolean;
  remainingMinutes: number;
  onDecision: (action: 'keep_6h' | 'end_1h' | 'end_2h' | 'end_now') => void;
  onDismiss: () => void;
  // S28: extend / schedule-end is host-only at every drive size.
  // Non-hosts see the prompt and the honest reason, buttons
  // disabled — never a tap that the server then refuses.
  isHost?: boolean;
  hostName?: string;
}

export default function SessionContinuationModal({
  visible,
  remainingMinutes,
  onDecision,
  onDismiss,
  isHost = false,
  hostName,
}: SessionContinuationModalProps): React.ReactElement | null {
  const { colors, isDark } = useTheme();

  if (!visible) return null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onDismiss}
    >
      <View style={styles.backdrop}>
        <View
          style={[
            styles.card,
            {
              backgroundColor: isDark
                ? colors.surfaceContainerHigh
                : colors.surface,
              borderColor: colors.divider,
            },
          ]}
        >
          {/* Header */}
          <View style={styles.header}>
            <View style={styles.titleRow}>
              <AppIcon name="timer" size={24} color={colors.primary} style={{ marginRight: 8 }} />
              <Text style={[styles.title, { color: colors.onSurface }]}>
                Continue Driving Session?
              </Text>
            </View>
            <TouchableOpacity
              onPress={onDismiss}
              style={styles.closeBtn}
              hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
              accessibilityRole="button"
              accessibilityLabel="Dismiss prompt"
            >
              <AppIcon name="close" size={18} color={colors.outline} />
            </TouchableOpacity>
          </View>

          <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
            Current session lease expires in{' '}
            <Text style={{ fontWeight: '700', color: colors.primary }}>
              {Math.max(1, remainingMinutes)} min
            </Text>
            .{' '}
            {isHost
              ? 'As host, you can extend the drive or schedule its end.'
              : `Only the host${hostName ? ` (${hostName})` : ''} can extend the drive or schedule its end — ask them to keep it going.`}
          </Text>

          {/* Action Buttons with comfortable >= 48dp touch targets */}
          <View style={styles.actions}>
            <TouchableOpacity
              style={[styles.btn, styles.primaryBtn, { backgroundColor: colors.primary, opacity: isHost ? 1 : 0.45 }]}
              onPress={() => onDecision('keep_6h')}
              disabled={!isHost}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel="Keep session for another 6 hours"
              accessibilityState={{ disabled: !isHost }}
            >
              <Text style={[styles.btnText, { color: colors.onPrimary }]}>
                Keep for Another 6 Hours
              </Text>
            </TouchableOpacity>

            <View style={styles.secondaryRow}>
              <TouchableOpacity
                style={[
                  styles.btn,
                  styles.secondaryBtn,
                  {
                    backgroundColor: isDark
                      ? colors.surfaceContainer
                      : colors.surfaceContainerLow,
                    borderColor: colors.outlineVariant,
                    opacity: isHost ? 1 : 0.45,
                  },
                ]}
                onPress={() => onDecision('end_1h')}
              disabled={!isHost}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel="End session in 1 hour"
              accessibilityState={{ disabled: !isHost }}
              >
                <Text style={[styles.secondaryText, { color: colors.onSurface }]}>
                  End in 1 Hour
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[
                  styles.btn,
                  styles.secondaryBtn,
                  {
                    backgroundColor: isDark
                      ? colors.surfaceContainer
                      : colors.surfaceContainerLow,
                    borderColor: colors.outlineVariant,
                    opacity: isHost ? 1 : 0.45,
                  },
                ]}
                onPress={() => onDecision('end_2h')}
              disabled={!isHost}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel="End session in 2 hours"
              accessibilityState={{ disabled: !isHost }}
              >
                <Text style={[styles.secondaryText, { color: colors.onSurface }]}>
                  End in 2 Hours
                </Text>
              </TouchableOpacity>
            </View>

            <TouchableOpacity
              style={[
                styles.btn,
                styles.destructiveBtn,
                { backgroundColor: colors.errorContainer },
              ]}
              onPress={() => onDecision('end_now')}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel="End drive now for both participants"
            >
              <Text style={[styles.destructiveText, { color: colors.error }]}>
                End Drive Now
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    justifyContent: 'flex-end',
    padding: Spacing.md,
  },
  card: {
    borderRadius: BorderRadius.xl,
    padding: Spacing.lg,
    borderWidth: 1,
    ...Shadows.ambient,
    marginBottom: Spacing.md,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.xs,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
    flex: 1,
  },
  icon: {
    fontSize: 22,
  },
  title: {
    ...Typography.titleMedium,
    fontWeight: '700',
    flex: 1,
  },
  closeBtn: {
    padding: Spacing.xs,
  },
  closeText: {
    fontSize: 18,
    fontWeight: '600',
  },
  subtitle: {
    ...Typography.bodySmall,
    lineHeight: 18,
    marginBottom: Spacing.md,
  },
  actions: {
    gap: Spacing.sm,
  },
  btn: {
    minHeight: 48,
    borderRadius: BorderRadius.md,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: Spacing.md,
  },
  primaryBtn: {
    ...Shadows.subtle,
  },
  btnText: {
    ...Typography.labelLarge,
    fontWeight: '700',
  },
  secondaryRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
  },
  secondaryBtn: {
    flex: 1,
    borderWidth: 1,
  },
  secondaryText: {
    ...Typography.labelMedium,
    fontWeight: '600',
  },
  destructiveBtn: {
    marginTop: Spacing.xs,
  },
  destructiveText: {
    ...Typography.labelLarge,
    fontWeight: '700',
  },
});
