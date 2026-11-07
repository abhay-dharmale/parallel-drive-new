import React, { memo, useState, useEffect } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import {
  ProximityResult,
  formatDistance,
  formatRelativeDirection,
  directionEmoji,
  formatEta,
} from '../utils/proximity';
import { shareSessionInvite } from '../utils/shareUtils';

export interface PartnerCardProps {
  partner: {
    id: string;
    displayName: string;
    isConnected: boolean;
    proximity: ProximityResult | null;
    lastSeen: number | null;
  } | null;
  sessionCode?: string;
  sessionStatus?: 'waiting' | 'active' | 'ended';
  roadRoute?: {
    distanceMeters: number;
    durationSeconds: number;
  } | null;
  isSelectedTarget?: boolean;
  onFocusPress?: () => void;
  style?: object;
}

function PartnerCard({
  partner,
  sessionCode,
  sessionStatus,
  roadRoute,
  isSelectedTarget,
  onFocusPress,
  style,
}: PartnerCardProps): React.ReactElement {
  const { colors, isDark } = useTheme();

  // Freshness tick every 2s
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 2000);
    return () => clearInterval(timer);
  }, []);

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
          style,
        ]}
      >
        <View style={styles.headerRow}>
          <Text style={[styles.cardTag, { color: colors.onSurfaceVariant }]}>
            PARTNER
          </Text>
          <View
            style={[
              styles.statusBadge,
              { backgroundColor: isDark ? colors.surfaceContainerHigh : colors.surfaceContainer },
            ]}
          >
            <View style={[styles.statusDot, { backgroundColor: colors.outline }]} />
            <Text style={[styles.statusText, { color: colors.outline }]}>Waiting</Text>
          </View>
        </View>

        <Text style={[styles.waitingTitle, { color: colors.onSurface }]} numberOfLines={1}>
          Invite Partner
        </Text>
        <Text style={[styles.waitingSub, { color: colors.onSurfaceVariant }]} numberOfLines={2}>
          Share code to join live drive
        </Text>

        {sessionCode ? (
          <View style={styles.codeRow}>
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
              <Text style={[styles.codeText, { color: colors.primary }]}>{sessionCode}</Text>
            </View>

            <TouchableOpacity
              onPress={() => shareSessionInvite({ code: sessionCode })}
              style={[styles.shareBtn, { backgroundColor: colors.primary }]}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel="Share invite link with partner"
            >
              <Text style={[styles.shareBtnText, { color: colors.onPrimary }]}>Share Link</Text>
            </TouchableOpacity>
          </View>
        ) : null}
      </View>
    );
  }

  const { displayName, isConnected, proximity, lastSeen } = partner;
  const diffSec = lastSeen ? Math.max(0, Math.round((now - lastSeen) / 1000)) : null;
  const isStale = diffSec !== null && diffSec > 15;

  let freshnessText = 'Locating...';
  if (diffSec !== null) {
    if (diffSec <= 4) freshnessText = 'Updated just now';
    else if (diffSec < 60) freshnessText = `Updated ${diffSec}s ago`;
    else freshnessText = `Updated ${Math.round(diffSec / 60)}m ago`;
  }

  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: isDark
            ? colors.surfaceContainerLow
            : colors.surfaceContainerLowest,
          borderColor: isSelectedTarget ? colors.primary : colors.divider,
        },
        style,
      ]}
    >
      {/* Header Row: Label & Status Dot */}
      <View style={styles.headerRow}>
        <Text style={[styles.cardTag, { color: colors.onSurfaceVariant }]}>PARTNER</Text>
        <View
          style={[
            styles.statusBadge,
            {
              backgroundColor: isStale
                ? colors.errorContainer
                : isDark
                ? 'rgba(78, 222, 163, 0.12)'
                : 'rgba(0, 86, 58, 0.08)',
            },
          ]}
        >
          <View
            style={[
              styles.statusDot,
              {
                backgroundColor: isStale
                  ? colors.error
                  : isConnected
                  ? colors.tertiary
                  : colors.outline,
              },
            ]}
          />
          <Text
            style={[
              styles.statusText,
              { color: isStale ? colors.error : colors.tertiary },
            ]}
          >
            {isStale ? 'Signal weak' : 'Live'}
          </Text>
        </View>
      </View>

      {/* Partner Name */}
      <Text style={[styles.partnerName, { color: colors.onSurface }]} numberOfLines={1}>
        {displayName || 'Partner'}
      </Text>

      {/* Direct GPS Proximity */}
      {proximity ? (
        <View style={styles.distanceBlock}>
          <Text style={[styles.directDistance, { color: colors.primary }]}>
            {formatDistance(proximity.distanceMeters)} away
          </Text>
          <Text
            style={[styles.directionLabel, { color: colors.onSurfaceVariant }]}
            numberOfLines={1}
          >
            {directionEmoji(proximity.direction)}{' '}
            {formatRelativeDirection(proximity.direction, proximity.isNearby)}
          </Text>
        </View>
      ) : (
        <Text style={[styles.subtleNote, { color: colors.onSurfaceVariant }]}>
          Calculating direct distance...
        </Text>
      )}

      {/* Optional Road Distance / Road ETA */}
      {roadRoute && (
        <View style={styles.roadBlock}>
          <Text style={[styles.roadDistance, { color: colors.onSurface }]}>
            {formatDistance(roadRoute.distanceMeters)} by road
          </Text>
          <Text style={[styles.roadEta, { color: colors.secondary }]}>
            {formatEta(roadRoute.durationSeconds)}
          </Text>
        </View>
      )}

      {/* Freshness & Focus Action */}
      <View style={styles.footerRow}>
        <Text style={[styles.freshnessText, { color: colors.outline }]}>
          {freshnessText}
        </Text>

        {onFocusPress && (
          <TouchableOpacity
            onPress={onFocusPress}
            style={[
              styles.focusBtn,
              {
                backgroundColor: isSelectedTarget
                  ? colors.primary
                  : isDark
                  ? colors.surfaceContainerHigh
                  : colors.surfaceContainer,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel={`Show ${displayName} on map`}
            hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
          >
            <Text
              style={[
                styles.focusBtnText,
                { color: isSelectedTarget ? colors.onPrimary : colors.primary },
              ]}
            >
              {isSelectedTarget ? 'On map' : 'Show'}
            </Text>
          </TouchableOpacity>
        )}
      </View>
    </View>
  );
}

export default memo(PartnerCard);

const styles = StyleSheet.create({
  card: {
    borderRadius: BorderRadius.xl,
    padding: Spacing.md,
    borderWidth: 1.5,
    minHeight: 160,
    justifyContent: 'space-between',
    ...Shadows.card,
  },
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 4,
  },
  cardTag: {
    ...Typography.labelMd,
    fontSize: 10,
    letterSpacing: 0.8,
    fontWeight: '700',
    textTransform: 'uppercase',
  },
  statusBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: Spacing.xs + 2,
    paddingVertical: 2,
    borderRadius: BorderRadius.full,
    gap: 4,
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statusText: {
    ...Typography.labelMd,
    fontSize: 10,
    fontWeight: '700',
  },
  partnerName: {
    ...Typography.titleMd,
    fontSize: 16,
    fontWeight: '800',
    marginTop: 2,
  },
  distanceBlock: {
    marginVertical: 4,
  },
  directDistance: {
    ...Typography.titleLg,
    fontSize: 18,
    fontWeight: '800',
    letterSpacing: -0.3,
  },
  directionLabel: {
    ...Typography.bodySm,
    fontSize: 12,
    fontWeight: '500',
    marginTop: 1,
  },
  roadBlock: {
    marginTop: 2,
    paddingTop: 3,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: 'rgba(150, 150, 150, 0.2)',
  },
  roadDistance: {
    ...Typography.bodySm,
    fontSize: 12,
    fontWeight: '700',
  },
  roadEta: {
    ...Typography.labelMd,
    fontSize: 11,
    fontWeight: '600',
  },
  subtleNote: {
    ...Typography.bodySm,
    fontSize: 12,
    fontStyle: 'italic',
    marginVertical: 4,
  },
  footerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 6,
  },
  freshnessText: {
    ...Typography.bodySm,
    fontSize: 10,
    fontWeight: '500',
    flex: 1,
  },
  focusBtn: {
    paddingHorizontal: Spacing.sm + 2,
    paddingVertical: 3,
    borderRadius: BorderRadius.full,
  },
  focusBtnText: {
    ...Typography.labelMd,
    fontSize: 11,
    fontWeight: '700',
  },
  waitingTitle: {
    ...Typography.titleMd,
    fontWeight: '700',
    fontSize: 15,
    marginTop: 4,
  },
  waitingSub: {
    ...Typography.bodySm,
    fontSize: 12,
    marginTop: 2,
  },
  codeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    marginTop: 6,
  },
  codeChip: {
    paddingHorizontal: Spacing.md,
    paddingVertical: 5,
    borderRadius: BorderRadius.full,
  },
  codeText: {
    ...Typography.labelLg,
    fontSize: 15,
    letterSpacing: 2,
    fontWeight: '800',
  },
  shareBtn: {
    paddingHorizontal: Spacing.md,
    paddingVertical: 6,
    borderRadius: BorderRadius.full,
  },
  shareBtnText: {
    ...Typography.labelSm,
    fontSize: 12,
    fontWeight: '700',
  },
});
