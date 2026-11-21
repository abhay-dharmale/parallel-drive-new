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
import React from 'react';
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
import { formatDistance, formatEta } from '../utils/proximity';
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

  if (!visible || !proposal) return null;

  const { proposerName, destinationName, routeSummary } = proposal;
  const deltaSec = routeSummary?.deltaDurationSeconds ?? proposal.deltaDurationSeconds ?? 0;
  const deltaMeters = routeSummary?.deltaDistanceMeters ?? proposal.deltaDistanceMeters ?? 0;

  const timeDeltaText =
    deltaSec === 0
      ? 'Same estimated time'
      : deltaSec > 0
      ? `+${Math.round(deltaSec / 60)} min longer`
      : `${Math.round(Math.abs(deltaSec) / 60)} min faster`;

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
      onRequestClose={onReject}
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
              onPress={onReject}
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
            {proposerName} suggested a route change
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
                {proposal.routeTitle || proposal.alternativeRouteSummary || 'Alternative Route'}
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

              <View style={styles.statDivider} />

              <View style={styles.statCol}>
                <Text style={[styles.statVal, { color: colors.primary }]}>
                  {formatEta(routeSummary?.durationSeconds ?? 0)}
                </Text>
                <Text
                  style={[
                    styles.statSub,
                    {
                      color: deltaSec <= 0 ? colors.tertiary : colors.onSurfaceVariant,
                      fontWeight: deltaSec <= 0 ? '700' : '500',
                    },
                  ]}
                >
                  {timeDeltaText}
                </Text>
              </View>
            </View>
          </View>

          {/* Privacy & Local Calculation Notice */}
          <View style={styles.privacyNotice}>
            <AppIcon name="privacy" size={18} color={colors.primary} style={{ marginRight: 8, marginTop: 2 }} />
            <Text style={[styles.privacyText, { color: colors.onSurfaceVariant }]}>
              Exact GPS coordinates are never exchanged. If accepted, your navigation will recalculate locally from your location to{' '}
              <Text style={{ fontWeight: '700' }}>{destinationName}</Text>.
            </Text>
          </View>

          {/* Action Buttons */}
          <View style={styles.actions}>
            <TouchableOpacity
              onPress={onAccept}
              style={[styles.acceptBtn, { backgroundColor: colors.cobalt, flexDirection: 'row', alignItems: 'center', justifyContent: 'center' }]}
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
              onPress={onReject}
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
