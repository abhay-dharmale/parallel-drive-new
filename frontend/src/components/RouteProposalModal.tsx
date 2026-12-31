/**
 * RouteProposalModal.tsx — route suggestion banner (Phase 3B).
 *
 * Local-decide + tally: a suggestion each driver decides on for
 * their OWN car only. This is a non-modal banner sheet anchored
 * above the dock — never a stacked Modal while driving, and
 * incoming suggestions queue behind it one at a time (AppContext
 * routeProposalQueue). Dismissing (×) is not a vote; "Keep my
 * route" is the decline vote, "Switch my route" the accept.
 *
 * Privacy invariant: previews are calculated from the recipient's
 * own GPS to the shared destination; the proposer's origin or
 * coordinate geometry is never exchanged or displayed.
 */
import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { formatDistance } from '../utils/proximity';
import { RouteProposalItem } from '../context/AppContext';
import AppIcon from './AppIcon';

export type RouteProposalData = RouteProposalItem;

interface Props {
  visible: boolean;
  proposal: RouteProposalItem | null;
  recipientLocalRoute?: {
    distanceMeters: number;
    durationSeconds: number;
  } | null;
  /** Suggestions queued behind this one. */
  queuedCount?: number;
  onAccept: () => void;
  onReject: () => void;
  /** Dismiss without voting. Defaults to onReject for old callers. */
  onDismiss?: () => void;
}

export default function RouteProposalModal({
  visible,
  proposal,
  queuedCount = 0,
  onAccept,
  onReject,
  onDismiss,
}: Props): React.ReactElement | null {
  const { colors, isDark } = useTheme();
  const insets = useSafeAreaInsets();
  // First decision tap wins; both buttons disable instantly so an
  // accept+decline double-tap cannot fire twice. Reset per proposal.
  const [decided, setDecided] = useState(false);
  const proposalId = proposal?.id;
  useEffect(() => {
    setDecided(false);
  }, [proposalId, visible]);

  if (!visible || !proposal) return null;

  const decide = (fn: () => void) => () => {
    if (decided) return;
    setDecided(true);
    fn();
  };

  const { proposerName, destinationName, routeSummary } = proposal;
  const deltaMeters = routeSummary?.deltaDistanceMeters ?? proposal.deltaDistanceMeters ?? 0;
  const distDeltaText =
    deltaMeters === 0
      ? 'Same distance'
      : deltaMeters > 0
        ? `+${(deltaMeters / 1000).toFixed(1)} km longer`
        : `${(Math.abs(deltaMeters) / 1000).toFixed(1)} km shorter`;

  return (
    <View
      style={[styles.root, { bottom: Math.max(insets.bottom + 96, 120) }]}
      pointerEvents="box-none"
    >
      <View
        style={[
          styles.container,
          {
            backgroundColor: isDark
              ? colors.surfaceContainerLow
              : colors.surfaceContainerLowest,
            borderColor: colors.divider,
          },
        ]}
        accessibilityLabel={`Route suggestion from ${proposerName}`}
      >
        <View style={styles.header}>
          <View style={[styles.badge, { backgroundColor: colors.primaryContainer }]}>
            <Text style={[styles.badgeText, { color: colors.onPrimary }]}>
              ROUTE SUGGESTION
            </Text>
          </View>
          {queuedCount > 0 ? (
            <Text style={[styles.queuedText, { color: colors.onSurfaceVariant }]}>
              +{queuedCount} more
            </Text>
          ) : null}
          <TouchableOpacity
            onPress={decide(onDismiss ?? onReject)}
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
            accessibilityLabel="Dismiss route suggestion without voting"
          >
            <AppIcon name="close" size={18} color={colors.onSurface} />
          </TouchableOpacity>
        </View>

        <Text style={[styles.title, { color: colors.onSurface }]}>
          {proposerName} suggested a new route
        </Text>
        <Text style={[styles.destinationLabel, { color: colors.onSurfaceVariant }]}>
          To{' '}
          <Text style={{ color: colors.primary, fontWeight: '700' }}>
            {destinationName}
          </Text>
          {' · '}
          {proposal.alternativeRouteSummary || proposal.routeTitle || 'Alternative Route'}
          {' · '}
          {formatDistance(routeSummary?.distanceMeters ?? 0)} ({distDeltaText})
        </Text>
        <Text style={[styles.localNote, { color: colors.onSurfaceVariant }]}>
          Switching changes only your route — everyone else decides for themselves.
        </Text>

        <View style={styles.actions}>
          <TouchableOpacity
            onPress={decide(onAccept)}
            disabled={decided}
            style={[
              styles.acceptBtn,
              { backgroundColor: colors.cobaltFill, opacity: decided ? 0.55 : 1 },
            ]}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel="Switch my route"
          >
            <AppIcon name="route" size={18} color="#FFFFFF" style={{ marginRight: 8 }} />
            <Text style={styles.acceptText}>Switch my route</Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={decide(onReject)}
            disabled={decided}
            style={[
              styles.rejectBtn,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainerHigh
                  : colors.surfaceContainer,
                borderColor: colors.divider,
              },
            ]}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel="Keep my route"
          >
            <Text style={[styles.rejectText, { color: colors.onSurface }]}>
              Keep my route
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    position: 'absolute',
    left: Spacing.md,
    right: Spacing.md,
    zIndex: 900,
  },
  container: {
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.md,
    paddingBottom: Spacing.md,
    ...Shadows.ambient,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: Spacing.sm,
    gap: Spacing.sm,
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
  queuedText: {
    ...Typography.bodySm,
    fontSize: 12,
    fontWeight: '600',
  },
  closeBtn: {
    marginLeft: 'auto',
    width: 32,
    height: 32,
    borderRadius: 16,
    justifyContent: 'center',
    alignItems: 'center',
  },
  title: {
    ...Typography.titleLg,
    fontSize: 18,
    fontWeight: '700',
    lineHeight: 24,
  },
  destinationLabel: {
    ...Typography.bodySm,
    fontSize: 13,
    marginTop: 4,
  },
  localNote: {
    ...Typography.bodySm,
    fontSize: 12,
    marginTop: 4,
    marginBottom: Spacing.md,
  },
  actions: {
    flexDirection: 'row',
    gap: Spacing.sm,
  },
  acceptBtn: {
    flex: 1,
    borderRadius: BorderRadius.md,
    paddingVertical: 13,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  acceptText: {
    ...Typography.labelLg,
    fontSize: 15,
    fontWeight: '700',
    color: '#FFFFFF',
  },
  rejectBtn: {
    flex: 1,
    borderRadius: BorderRadius.md,
    paddingVertical: 13,
    alignItems: 'center',
    borderWidth: 1,
  },
  rejectText: {
    ...Typography.labelLg,
    fontSize: 15,
    fontWeight: '600',
  },
});
