import React, { memo, useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator, Linking, Platform } from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { DestinationData } from '../context/AppContext';
import { formatDistance, formatEta } from '../utils/proximity';
import { RouteOption } from '../services/routingService';
import {
  SHARED_DESTINATION_CLEAR_COPY,
  destinationAttributionLabel,
  type DestinationLastChange,
} from '../utils/groupSemantics';
import AppIcon from './AppIcon';

export interface DestinationCardProps {
  destination: DestinationData | null;
  roadRoute?: {
    distanceMeters: number;
    durationSeconds: number;
  } | null;
  alternativeRoutes?: RouteOption[];
  selectedRouteId?: string;
  onSelectRoute?: (route: RouteOption) => void;
  onProposeRoute?: (route: RouteOption) => void;
  isCalculatingRoute?: boolean;
  routeFailed?: boolean;
  isSelectedTarget?: boolean;
  onFocusPress?: () => void;
  onChangePress: () => void;
  onClearPress: () => void;
  /** Who last set/cleared it (shared-destination attribution). */
  lastChange?: DestinationLastChange | null;
  myUserId?: string | null;
  style?: object;
}

function DestinationCard({
  destination,
  roadRoute,
  alternativeRoutes,
  selectedRouteId,
  onSelectRoute,
  onProposeRoute,
  isCalculatingRoute,
  routeFailed,
  isSelectedTarget,
  onFocusPress,
  onChangePress,
  onClearPress,
  lastChange,
  myUserId,
  style,
}: DestinationCardProps): React.ReactElement {
  const { colors, isDark } = useTheme();
  const [confirmingClear, setConfirmingClear] = useState(false);
  // A new destination never inherits a stale clear confirmation.
  useEffect(() => {
    setConfirmingClear(false);
  }, [destination?.name, destination?.lat, destination?.lng]);

  if (!destination) {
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
            DESTINATION
          </Text>
        </View>

        <Text style={[styles.emptyTitle, { color: colors.onSurface }]} numberOfLines={1}>
          No destination
        </Text>
        <Text style={[styles.emptySub, { color: colors.onSurfaceVariant }]} numberOfLines={2}>
          Shared with everyone in this drive — anyone can change it.
        </Text>

        <TouchableOpacity
          onPress={onChangePress}
          style={[styles.setBtn, { backgroundColor: colors.cobaltFill }]}
          accessibilityRole="button"
          accessibilityLabel="Set shared destination"
          activeOpacity={0.8}
        >
          <Text style={[styles.setBtnText, { color: colors.onPrimary }]}>Set Destination</Text>
        </TouchableOpacity>
      </View>
    );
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
      {/* Header Row: Label & Actions */}
      <View style={styles.headerRow}>
        <Text style={[styles.cardTag, { color: colors.onSurfaceVariant }]}>DESTINATION</Text>
        <TouchableOpacity
          onPress={() => setConfirmingClear(true)}
          style={[styles.miniActionBtn, { backgroundColor: colors.errorContainer }]}
          accessibilityRole="button"
          accessibilityLabel="Clear destination"
          hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
        >
          <AppIcon name="close" size={14} color={colors.error} />
        </TouchableOpacity>
      </View>

      {/* Main Body: Tapping focuses destination on map */}
      <TouchableOpacity
        activeOpacity={0.88}
        onPress={onFocusPress}
        style={styles.bodyTouchable}
        accessibilityRole="button"
        accessibilityLabel={`Show destination ${destination.name} on map`}
      >
        {/* Destination Name */}
        <Text
          style={[styles.destName, { color: colors.onSurface }]}
          numberOfLines={2}
        >
          {destination.name}
        </Text>

        {/* Road Routing Metrics */}
        <View style={styles.metricsBlock}>
          {isCalculatingRoute ? (
            <View style={styles.calculatingRow}>
              <ActivityIndicator size="small" color={colors.primary} />
              <Text style={[styles.calculatingText, { color: colors.primary }]}>
                Calculating route…
              </Text>
            </View>
          ) : roadRoute ? (
            <>
              <Text style={[styles.roadDistance, { color: colors.primary }]}>
                {formatDistance(roadRoute.distanceMeters)} by road
              </Text>
              <Text style={[styles.roadDuration, { color: colors.onSurfaceVariant }]}>
                {formatEta(roadRoute.durationSeconds)}
              </Text>
            </>
          ) : routeFailed ? (
            <Text style={[styles.failedText, { color: colors.error }]}>
              Route estimate unavailable
            </Text>
          ) : (
            <Text style={[styles.calculatingText, { color: colors.onSurfaceVariant }]}>
              Waiting for GPS fix...
            </Text>
          )}
        </View>
      </TouchableOpacity>

      {confirmingClear ? (
        <View style={styles.confirmClearRow}>
          <Text
            style={[styles.confirmClearText, { color: colors.onSurface }]}
            numberOfLines={2}
          >
            {SHARED_DESTINATION_CLEAR_COPY}
          </Text>
          <TouchableOpacity
            onPress={() => setConfirmingClear(false)}
            accessibilityRole="button"
            accessibilityLabel="Keep destination"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <Text style={[styles.changeBtnText, { color: colors.primary }]}>
              Keep
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => {
              setConfirmingClear(false);
              onClearPress();
            }}
            accessibilityRole="button"
            accessibilityLabel="Clear destination for everyone"
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          >
            <Text style={[styles.changeBtnText, { color: colors.error }]}>
              Clear
            </Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {/* Footer: shared attribution + Change Destination Button */}
      <View style={styles.footerRow}>
        <Text
          style={[styles.routeStatusText, { color: colors.outline }]}
          numberOfLines={1}
        >
          {destinationAttributionLabel(lastChange, myUserId)}
        </Text>

        <TouchableOpacity
          onPress={onChangePress}
          style={[
            styles.changeBtn,
            {
              backgroundColor: isDark
                ? colors.surfaceContainerHigh
                : colors.surfaceContainer,
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel="Change destination"
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
        >
          <Text style={[styles.changeBtnText, { color: colors.primary }]}>
            Change
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

export default memo(DestinationCard);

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
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  miniActionBtn: {
    paddingHorizontal: Spacing.xs + 3,
    paddingVertical: 2,
    borderRadius: BorderRadius.full,
  },
  miniActionText: {
    ...Typography.labelMd,
    fontSize: 10,
    fontWeight: '700',
  },
  bodyTouchable: {
    flex: 1,
    justifyContent: 'center',
    marginVertical: 2,
  },
  destName: {
    ...Typography.titleMd,
    fontSize: 15,
    fontWeight: '800',
    lineHeight: 19,
    marginTop: 2,
  },
  metricsBlock: {
    marginVertical: 4,
  },
  calculatingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs,
  },
  calculatingText: {
    ...Typography.bodySm,
    fontSize: 12,
    fontWeight: '600',
  },
  roadDistance: {
    ...Typography.titleLg,
    fontSize: 18,
    fontWeight: '800',
    letterSpacing: -0.3,
  },
  roadDuration: {
    ...Typography.bodySm,
    fontSize: 12,
    fontWeight: '600',
    marginTop: 1,
  },
  failedText: {
    ...Typography.bodySm,
    fontSize: 12,
    fontWeight: '600',
  },
  footerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 8,
  },
  routeStatusText: {
    ...Typography.bodySm,
    fontSize: 10,
    fontWeight: '500',
  },
  changeBtn: {
    paddingHorizontal: Spacing.sm + 4,
    paddingVertical: 3,
    borderRadius: BorderRadius.full,
  },
  changeBtnText: {
    ...Typography.labelMd,
    fontSize: 11,
    fontWeight: '700',
  },
  altsContainer: {
    marginTop: 8,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: 'rgba(0,0,0,0.06)',
  },
  altsTag: {
    ...Typography.labelSm,
    fontSize: 9,
    fontWeight: '800',
    letterSpacing: 1,
    marginBottom: 6,
  },
  altsPillsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  altPill: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: BorderRadius.full,
    borderWidth: 1,
  },
  altPillText: {
    ...Typography.labelSm,
    fontSize: 11,
    fontWeight: '600',
  },
  proposeBtn: {
    marginTop: 8,
    paddingVertical: 7,
    paddingHorizontal: 12,
    borderRadius: BorderRadius.md,
    alignItems: 'center',
  },
  proposeBtnText: {
    ...Typography.labelSm,
    fontSize: 12,
    fontWeight: '700',
  },
  emptyTitle: {
    ...Typography.titleMd,
    fontWeight: '700',
    fontSize: 15,
    marginTop: 4,
  },
  emptySub: {
    ...Typography.bodySm,
    fontSize: 12,
    marginTop: 2,
  },
  setBtn: {
    alignSelf: 'flex-start',
    paddingHorizontal: Spacing.md,
    paddingVertical: 6,
    borderRadius: BorderRadius.full,
    marginTop: 6,
  },
  setBtnText: {
    ...Typography.labelLg,
    fontSize: 12,
    fontWeight: '700',
  },
  confirmClearRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    marginTop: 8,
  },
  confirmClearText: {
    ...Typography.bodySm,
    fontSize: 12,
    fontWeight: '700',
    flex: 1,
  },
});
