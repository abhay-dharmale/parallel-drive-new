/**
 * NavInviteModal.tsx
 *
 * Shown when the partner starts turn-by-turn navigation on their device:
 * offers to start navigation here too. Accepting starts navigation on this
 * device's own locally calculated route to the shared destination —
 * nothing about the partner's position or route geometry is exchanged.
 */
import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Modal,
  TouchableOpacity,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import AppIcon from './AppIcon';

interface Props {
  visible: boolean;
  fromName: string | null;
  canStart: boolean;
  onAccept: () => void;
  onDecline: () => void;
}

export default function NavInviteModal({
  visible,
  fromName,
  canStart,
  onAccept,
  onDecline,
}: Props): React.ReactElement | null {
  const { colors, isDark } = useTheme();
  const insets = useSafeAreaInsets();
  // PR-4: first tap wins (see RouteProposalModal).
  const [decided, setDecided] = useState(false);
  useEffect(() => {
    if (visible) setDecided(false);
  }, [visible]);

  if (!visible) return null;

  const decide = (fn: () => void) => () => {
    if (decided) return;
    setDecided(true);
    fn();
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={decide(onDecline)}
    >
      <View style={styles.backdrop}>
        <View
          style={[
            styles.container,
            {
              backgroundColor: isDark
                ? colors.surfaceContainerLow
                : colors.surfaceContainerLowest,
              borderColor: colors.divider,
              paddingBottom: Math.max(insets.bottom + 16, Spacing.lg),
            },
          ]}
        >
          <View style={styles.header}>
            <View style={[styles.badge, { backgroundColor: colors.primaryContainer }]}>
              <Text style={[styles.badgeText, { color: colors.onPrimary }]}>
                NAVIGATION
              </Text>
            </View>
            <TouchableOpacity
              onPress={decide(onDecline)}
              disabled={decided}
              style={[
                styles.closeBtn,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainer
                    : colors.surfaceContainerHigh,
                },
              ]}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel="Dismiss navigation invite"
            >
              <AppIcon name="close" size={18} color={colors.onSurface} />
            </TouchableOpacity>
          </View>

          <Text style={[styles.title, { color: colors.onSurface }]}>
            {fromName || 'Partner'} started navigation
          </Text>
          <Text style={[styles.body, { color: colors.onSurfaceVariant }]}>
            {canStart
              ? 'Start navigation on your device too? You will follow your own route to the same destination.'
              : 'Set a destination first, then you can start navigation from the drive screen.'}
          </Text>

          <View style={styles.actions}>
            <TouchableOpacity
              onPress={decide(onAccept)}
              disabled={!canStart || decided}
              style={[
                styles.acceptBtn,
                {
                  backgroundColor: colors.cobaltFill,
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'center',
                  opacity: canStart && !decided ? 1 : 0.45,
                },
              ]}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel="Start navigation too"
            >
              <AppIcon name="navigate" size={18} color="#FFFFFF" style={{ marginRight: 8 }} />
              <Text style={[styles.acceptText, { color: '#FFFFFF' }]}>
                Start Navigation
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={decide(onDecline)}
              disabled={decided}
              style={[
                styles.rejectBtn,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainerHigh
                    : colors.surfaceContainer,
                  borderColor: colors.divider,
                  borderWidth: 1,
                },
              ]}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel="Not now"
            >
              <Text style={[styles.rejectText, { color: colors.onSurface }]}>
                Not Now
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
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'flex-end',
  },
  container: {
    borderTopLeftRadius: BorderRadius.xl,
    borderTopRightRadius: BorderRadius.xl,
    borderTopWidth: 1,
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.lg,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: Spacing.sm,
  },
  badge: {
    paddingHorizontal: Spacing.sm,
    paddingVertical: 3,
    borderRadius: BorderRadius.sm,
  },
  badgeText: {
    ...Typography.labelSm,
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 1,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    justifyContent: 'center',
    alignItems: 'center',
  },
  title: {
    ...Typography.titleLg,
    fontSize: 20,
    fontWeight: '700',
    lineHeight: 26,
    marginTop: 4,
  },
  body: {
    ...Typography.bodySm,
    fontSize: 13,
    lineHeight: 19,
    marginTop: 6,
    marginBottom: Spacing.lg,
  },
  actions: {
    gap: Spacing.sm,
  },
  acceptBtn: {
    borderRadius: BorderRadius.md,
    paddingVertical: 14,
    alignItems: 'center',
  },
  acceptText: {
    ...Typography.labelLg,
    fontSize: 16,
    fontWeight: '700',
  },
  rejectBtn: {
    borderRadius: BorderRadius.md,
    paddingVertical: 14,
    alignItems: 'center',
  },
  rejectText: {
    ...Typography.labelLg,
    fontSize: 15,
    fontWeight: '600',
  },
});
