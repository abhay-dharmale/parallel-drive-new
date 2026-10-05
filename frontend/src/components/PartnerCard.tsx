import React, { memo } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { directionEmoji } from '../utils/proximity';

interface PartnerCardProps {
  partner: {
    id: string;
    displayName: string;
    isConnected: boolean;
    proximity: { distance: number; direction: string; etaMinutes: number } | null;
    lastSeen: number | null;
  } | null;
  sessionCode?: string;
  sessionStatus?: 'waiting' | 'active' | 'ended';
}

function PartnerCard({ partner, sessionCode, sessionStatus }: PartnerCardProps): React.ReactElement {
  const { colors, isDark } = useTheme();
  const isWaiting = !partner || !partner.isConnected || sessionStatus === 'waiting';

  if (isWaiting) {
    return (
      <View
        style={[
          styles.card,
          {
            backgroundColor: isDark
              ? colors.surfaceContainerLow
              : colors.surfaceContainerLowest,
            borderColor: colors.divider,
          },
        ]}
      >
        <View style={styles.waitingContent}>
          <View
            style={[
              styles.pulseRing,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainer
                  : colors.surfaceContainerHigh,
                borderColor: colors.outlineVariant,
              },
            ]}
          />
          <Text style={[styles.waitingTitle, { color: colors.onSurface }]}>
            Waiting for partner...
          </Text>
          <Text style={[styles.waitingSubtitle, { color: colors.onSurfaceVariant }]}>
            Share this code to invite your partner
          </Text>
          {sessionCode && (
            <View
              style={[
                styles.codeChip,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainerHigh
                    : colors.surfaceContainer,
                },
              ]}
            >
              <Text style={[styles.codeText, { color: colors.primary }]}>
                {sessionCode}
              </Text>
            </View>
          )}
        </View>
      </View>
    );
  }

  const { displayName, isConnected, proximity, lastSeen } = partner;
  const isStale = lastSeen !== null && Date.now() - lastSeen > 15000;

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: isDark
            ? colors.surfaceContainerLow
            : colors.surfaceContainerLowest,
          borderColor: colors.divider,
        },
      ]}
    >
      {/* Partner header */}
      <View style={styles.partnerHeader}>
        <View style={styles.nameRow}>
          <View
            style={[
              styles.onlineDot,
              { backgroundColor: isConnected ? colors.tertiary : colors.outline },
            ]}
          />
          <Text style={[styles.partnerName, { color: colors.onSurface }]}>
            {displayName}
          </Text>
        </View>
        {isStale && (
          <Text style={[styles.staleText, { color: colors.error }]}>Signal weak</Text>
        )}
      </View>

      {/* Proximity data */}
      {proximity ? (
        <View style={styles.proximityGrid}>
          <View style={styles.proximityItem}>
            <Text style={[styles.proximityValue, { color: colors.onSurface }]}>
              {proximity.distance < 1
                ? `${Math.round(proximity.distance * 1000)}m`
                : `${proximity.distance} km`}
            </Text>
            <Text style={[styles.proximityLabel, { color: colors.onSurfaceVariant }]}>
              away
            </Text>
          </View>

          <View style={[styles.divider, { backgroundColor: colors.divider }]} />

          <View style={styles.proximityItem}>
            <Text style={[styles.proximityValue, { color: colors.onSurface }]}>
              {directionEmoji(proximity.direction)} {proximity.direction}
            </Text>
            <Text style={[styles.proximityLabel, { color: colors.onSurfaceVariant }]}>
              direction
            </Text>
          </View>

          <View style={[styles.divider, { backgroundColor: colors.divider }]} />

          <View style={styles.proximityItem}>
            <Text style={[styles.proximityValue, { color: colors.primary }]}>
              {proximity.etaMinutes === 0
                ? 'Near!'
                : `~${proximity.etaMinutes} min`}
            </Text>
            <Text style={[styles.proximityLabel, { color: colors.onSurfaceVariant }]}>
              est. arrival
            </Text>
          </View>
        </View>
      ) : (
        <Text style={[styles.loadingProximity, { color: colors.onSurfaceVariant }]}>
          Calculating distance...
        </Text>
      )}
    </View>
  );
}

export default memo(PartnerCard);

const styles = StyleSheet.create({
  card: {
    borderRadius: BorderRadius.xl,
    padding: Spacing.xl,
    borderWidth: 1,
    ...Shadows.card,
  },
  waitingContent: {
    alignItems: 'center',
    paddingVertical: Spacing.md,
    gap: Spacing.sm,
  },
  pulseRing: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 2,
    marginBottom: Spacing.xs,
  },
  waitingTitle: {
    ...Typography.titleMd,
    fontWeight: '700',
  },
  waitingSubtitle: {
    ...Typography.bodySm,
    textAlign: 'center',
  },
  codeChip: {
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full,
    marginTop: Spacing.xs,
  },
  codeText: {
    ...Typography.headlineMd,
    fontSize: 22,
    letterSpacing: 4,
    fontWeight: '800',
  },
  partnerHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: Spacing.md,
  },
  nameRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  onlineDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  staleText: {
    ...Typography.bodySm,
    fontWeight: '600',
  },
  proximityGrid: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  proximityItem: {
    flex: 1,
    alignItems: 'center',
    gap: 2,
  },
  divider: {
    width: 1,
    height: 32,
    opacity: 0.5,
  },
  proximityValue: {
    ...Typography.titleLg,
    fontSize: 18,
    fontWeight: '800',
  },
  proximityLabel: {
    ...Typography.labelMd,
    fontSize: 11,
    letterSpacing: 0.3,
  },
  loadingProximity: {
    ...Typography.bodyMd,
    textAlign: 'center',
    paddingVertical: Spacing.sm,
  },
  partnerName: {
    ...Typography.titleMd,
    fontWeight: '700',
  },
});
