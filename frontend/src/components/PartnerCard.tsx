import React, { memo, useEffect, useState } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { Colors, Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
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
  const [, refresh] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => refresh((value) => value + 1), 5000);
    return () => clearInterval(timer);
  }, []);

  const isWaiting = !partner || !partner.isConnected || sessionStatus === 'waiting';

  if (isWaiting) {
    return (
      <View style={styles.card}>
        <View style={styles.waitingContent}>
          <View style={styles.pulseRing} />
          <Text style={styles.waitingTitle}>Waiting for partner...</Text>
          <Text style={styles.waitingSubtitle}>Share this code to invite your partner</Text>
          {sessionCode && (
            <View style={styles.codeChip}>
              <Text style={styles.codeText}>{sessionCode}</Text>
            </View>
          )}
        </View>
      </View>
    );
  }

  const { displayName, isConnected, proximity, lastSeen } = partner;

  const isStale = lastSeen && Date.now() - lastSeen > 15000; // 15s without update

  return (
    <View style={styles.card}>
      {/* Partner header */}
      <View style={styles.partnerHeader}>
        <View style={styles.nameRow}>
          <View style={[styles.onlineDot, !isConnected && styles.offlineDot]} />
          <Text style={styles.partnerName}>{displayName}</Text>
        </View>
        {isStale && (
          <Text style={styles.staleText}>Signal lost</Text>
        )}
      </View>

      {/* Proximity data */}
      {proximity ? (
        <View style={styles.proximityGrid}>
          <View style={styles.proximityItem}>
            <Text style={styles.proximityValue}>
              {proximity.distance < 1
                ? `${Math.round(proximity.distance * 1000)}m`
                : `${proximity.distance} km`}
            </Text>
            <Text style={styles.proximityLabel}>away</Text>
          </View>

          <View style={styles.divider} />

          <View style={styles.proximityItem}>
            <Text style={styles.proximityValue}>
              {directionEmoji(proximity.direction)} {proximity.direction}
            </Text>
            <Text style={styles.proximityLabel}>direction</Text>
          </View>

          <View style={styles.divider} />

          <View style={styles.proximityItem}>
            <Text style={styles.proximityValue}>
              {proximity.etaMinutes === 0
                ? 'Near!'
                : `~${proximity.etaMinutes} min`}
            </Text>
            <Text style={styles.proximityLabel}>est. arrival</Text>
          </View>
        </View>
      ) : (
        <Text style={styles.loadingProximity}>Calculating distance...</Text>
      )}
    </View>
  );
}

export default memo(PartnerCard);

const styles = StyleSheet.create({
  card: {
    backgroundColor: Colors.surfaceContainerLowest,
    borderRadius: BorderRadius.lg,
    padding: Spacing.lg,
    ...Shadows.card,
  },
  waitingContent: { alignItems: 'center', paddingVertical: Spacing.lg, gap: Spacing.md },
  pulseRing: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: Colors.surfaceContainer,
    borderWidth: 2,
    borderColor: Colors.outlineVariant,
  },
  waitingTitle: { ...Typography.titleMd, color: Colors.onSurface },
  waitingSubtitle: { ...Typography.bodyMd, color: Colors.onSurfaceVariant, textAlign: 'center' },
  codeChip: {
    backgroundColor: Colors.primaryFixed,
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.sm,
    borderRadius: BorderRadius.full,
    marginTop: Spacing.sm,
  },
  codeText: {
    ...Typography.headlineMd,
    color: Colors.primary,
    letterSpacing: 4,
  },
  partnerHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: Spacing.lg,
  },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.sm },
  onlineDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#22C55E', // green online
  },
  offlineDot: { backgroundColor: Colors.outline },
  staleText: { ...Typography.bodySm, color: Colors.outline },
  proximityGrid: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  proximityItem: { flex: 1, alignItems: 'center', gap: 2 },
  divider: { width: 1, height: 32, backgroundColor: Colors.outlineVariant, opacity: 0.3 },
  proximityValue: { ...Typography.titleMd, color: Colors.onSurface },
  proximityLabel: { ...Typography.labelMd, color: Colors.onSurfaceVariant },
  loadingProximity: { ...Typography.bodyMd, color: Colors.onSurfaceVariant },
  partnerName: { ...Typography.titleMd, color: Colors.onSurface },
});
