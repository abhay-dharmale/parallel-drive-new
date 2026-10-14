import React, { memo } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { DestinationData } from '../context/AppContext';
import { formatDistance, formatEta } from '../utils/proximity';

export interface DestinationCardProps {
  destination: DestinationData | null;
  roadRoute?: {
    distanceMeters: number;
    durationSeconds: number;
  } | null;
  isCalculatingRoute?: boolean;
  routeFailed?: boolean;
  isSelectedTarget?: boolean;
  onFocusPress?: () => void;
  onChangePress: () => void;
  onClearPress: () => void;
  style?: object;
}

function DestinationCard({
  destination,
  roadRoute,
  isCalculatingRoute,
  routeFailed,
  isSelectedTarget,
  onFocusPress,
  onChangePress,
  onClearPress,
  style,
}: DestinationCardProps): React.ReactElement {
  const { colors, isDark } = useTheme();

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
          Choose a shared destination for road ETA
        </Text>

        <TouchableOpacity
          onPress={onChangePress}
          style={[styles.setBtn, { backgroundColor: colors.primary }]}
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
        <View style={styles.actionsRow}>
          <TouchableOpacity
            onPress={onChangePress}
            style={[
              styles.miniActionBtn,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainerHigh
                  : colors.surfaceContainer,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Change destination"
            hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
          >
            <Text style={[styles.miniActionText, { color: colors.primary }]}>Change</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={onClearPress}
            style={[styles.miniActionBtn, { backgroundColor: colors.errorContainer }]}
            accessibilityRole="button"
            accessibilityLabel="Clear destination"
            hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
          >
            <Text style={[styles.miniActionText, { color: colors.error }]}>✕</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Destination Name */}
      <TouchableOpacity
        onPress={onChangePress}
        activeOpacity={0.8}
        accessibilityRole="button"
        accessibilityLabel={`Destination: ${destination.name}. Tap to edit.`}
      >
        <Text
          style={[styles.destName, { color: colors.onSurface }]}
          numberOfLines={2}
        >
          {destination.name}
        </Text>
      </TouchableOpacity>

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

      {/* Footer: Focus on Route Button */}
      <View style={styles.footerRow}>
        <Text style={[styles.routeStatusText, { color: colors.outline }]}>
          {roadRoute ? 'Road route active' : 'Live navigation'}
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
            accessibilityLabel="Show destination route on map"
            hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
          >
            <Text
              style={[
                styles.focusBtnText,
                { color: isSelectedTarget ? colors.onPrimary : colors.primary },
              ]}
            >
              {isSelectedTarget ? 'On map' : 'Show route'}
            </Text>
          </TouchableOpacity>
        )}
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
    marginTop: 6,
  },
  routeStatusText: {
    ...Typography.bodySm,
    fontSize: 10,
    fontWeight: '500',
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
});
