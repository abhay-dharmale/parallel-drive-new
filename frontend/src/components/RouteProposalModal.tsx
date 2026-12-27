/**
 * RouteProposalModal.tsx
 *
 * Dedicated route-change proposal decision sheet.
 * Displays partner recommendation, distance/duration deltas, and local route preview.
 *
 * Privacy Invariant:
 * Previews are calculated exclusively from the recipient's own GPS to the shared destination.
 * Proposer's raw origin or coordinate geometry is never exchanged or displayed.
 */
import React, { useEffect, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Modal,
  TouchableOpacity,
  Platform,
} from 'react-native';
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
  onAccept: () => void;
  onReject: () => void;
}

export default function RouteProposalModal({
  visible,
  proposal,
  recipientLocalRoute,
  onAccept,
  onReject,
}: Props): React.ReactElement | null {
  const { colors, isDark } = useTheme();
  const insets = useSafeAreaInsets();
  // PR-4: first decision tap wins; both buttons disable instantly
  // so an accept+decline double-tap cannot fire twice before the
  // parent unmounts the sheet. Reset for each new proposal.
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
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={decide(onReject)}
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
          {/* Header */}
          <View style={styles.header}>
            <View style={[styles.badge, { backgroundColor: colors.primaryContainer }]}>
              <Text style={[styles.badgeText, { color: colors.onPrimary }]}>
                ROUTE PROPOSAL
              </Text>
            </View>
            <TouchableOpacity
              onPress={decide(onReject)}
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
              accessibilityLabel="Dismiss route proposal"
            >
              <AppIcon name="close" size={18} color={colors.onSurface} />
            </TouchableOpacity>
          </View>

          {/* Heading */}
          <Text style={[styles.title, { color: colors.onSurface }]}>
            {proposerName} changed the route
          </Text>
          <Text style={[styles.destinationLabel, { color: colors.onSurfaceVariant }]}>
            Destination: <Text style={{ color: colors.primary, fontWeight: '700' }}>{destinationName}</Text>
          </Text>

          {/* Partner Metrics Summary */}
          <View
            style={[
              styles.metricsCard,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainer
                  : colors.surfaceContainerLow,
                borderColor: colors.divider,
              },
            ]}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
              <Text style={[styles.cardSectionTag, { color: colors.onSurfaceVariant, marginBottom: 0 }]}>
                PROPOSED ROUTE
              </Text>
              <Text style={{ fontSize: 13, fontWeight: '700', color: colors.cobalt }}>
                {proposal.alternativeRouteSummary || proposal.routeTitle || 'Alternative Route'}
              </Text>
            </View>

            <View style={styles.statsRow}>
              <View style={styles.statCol}>
                <Text style={[styles.statVal, { color: colors.onSurface }]}>
                  {formatDistance(routeSummary?.distanceMeters ?? 0)}
                </Text>
                <Text style={[styles.statSub, { color: colors.onSurfaceVariant }]}>
                  {distDeltaText}
                </Text>
              </View>
            </View>
          </View>

          {/* Privacy & Local Calculation Notice */}
          <View style={styles.privacyNotice}>
            <AppIcon name="privacy" size={18} color={colors.primary} style={{ marginRight: 8, marginTop: 2 }} />
            <Text style={[styles.privacyText, { color: colors.onSurfaceVariant }]}>
              No route coordinates are sent with this suggestion. If accepted, your navigation will recalculate locally from your location to{' '}
              <Text style={{ fontWeight: '700' }}>{destinationName}</Text>.
            </Text>
          </View>

          {/* Action Buttons */}
          <View style={styles.actions}>
            <TouchableOpacity
              onPress={decide(onAccept)}
              disabled={decided}
              style={[styles.acceptBtn, { backgroundColor: colors.cobalt, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', opacity: decided ? 0.55 : 1 }]}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel="Keep new route"
            >
              <AppIcon name="route" size={18} color="#FFFFFF" style={{ marginRight: 8 }} />
              <Text style={[styles.acceptText, { color: '#FFFFFF' }]}>
                Keep New Route
              </Text>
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
                  borderWidth: 1,
                },
              ]}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel="Keep existing route"
            >
              <Text style={[styles.rejectText, { color: colors.onSurface }]}>
                Keep Existing Route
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
  closeIcon: {
    fontSize: 15,
    fontWeight: '600',
  },
  title: {
    ...Typography.titleLg,
    fontSize: 20,
    fontWeight: '700',
    lineHeight: 26,
    marginTop: 4,
  },
  destinationLabel: {
    ...Typography.bodySm,
    fontSize: 13,
    marginTop: 4,
    marginBottom: Spacing.md,
  },
  metricsCard: {
    borderWidth: 1,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
    marginBottom: Spacing.md,
  },
  cardSectionTag: {
    ...Typography.labelSm,
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 1,
    marginBottom: Spacing.sm,
  },
  statsRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  statCol: {
    flex: 1,
    alignItems: 'center',
  },
  statDivider: {
    width: 1,
    height: 36,
    backgroundColor: 'rgba(0,0,0,0.08)',
  },
  statVal: {
    ...Typography.headlineMedium,
    fontSize: 20,
    fontWeight: '700',
  },
  statSub: {
    ...Typography.bodySm,
    fontSize: 12,
    marginTop: 2,
  },
  privacyNotice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: Spacing.sm,
    paddingHorizontal: Spacing.xs,
    marginBottom: Spacing.lg,
  },
  privacyIcon: {
    fontSize: 14,
    marginTop: 1,
  },
  privacyText: {
    ...Typography.bodySm,
    fontSize: 12,
    lineHeight: 17,
    flex: 1,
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
