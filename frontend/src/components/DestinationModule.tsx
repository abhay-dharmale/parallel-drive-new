import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { DestinationData } from '../context/AppContext';

interface DestinationModuleProps {
  destination: DestinationData | null;
  onChangePress: () => void;
  onClearPress: () => void;
}

export default function DestinationModule({
  destination,
  onChangePress,
  onClearPress,
}: DestinationModuleProps): React.ReactElement {
  const { colors, isDark } = useTheme();

  return (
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
    >
      <View style={styles.contentRow}>
        <View style={styles.leftSection}>
          <View style={styles.labelRow}>
            <View style={[styles.targetDot, { backgroundColor: colors.primary }]} />
            <Text style={[styles.label, { color: colors.onSurfaceVariant }]}>
              Destination
            </Text>
          </View>

          <TouchableOpacity
            onPress={onChangePress}
            activeOpacity={0.7}
            accessibilityRole="button"
            accessibilityLabel={
              destination ? `Change destination: ${destination.name}` : 'Set destination'
            }
          >
            <Text
              style={[
                styles.destinationText,
                { color: destination ? colors.onSurface : colors.outline },
              ]}
              numberOfLines={2}
            >
              {destination?.name ?? 'No destination set'}
            </Text>
            <Text style={[styles.secondaryText, { color: colors.primary }]}>
              {destination ? 'Tap to change' : 'Tap to set'}
            </Text>
          </TouchableOpacity>
        </View>

        <View style={styles.actions}>
          <TouchableOpacity
            onPress={onChangePress}
            style={[
              styles.actionBtn,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainerHigh
                  : colors.surfaceContainer,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Change destination"
            activeOpacity={0.8}
          >
            <Text style={[styles.actionBtnText, { color: colors.primary }]}>
              {destination ? 'Change' : 'Set'}
            </Text>
          </TouchableOpacity>

          {destination && (
            <TouchableOpacity
              onPress={onClearPress}
              style={[
                styles.clearBtn,
                {
                  backgroundColor: isDark
                    ? 'rgba(255, 107, 107, 0.12)'
                    : 'rgba(186, 26, 26, 0.08)',
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel="Clear destination"
              activeOpacity={0.7}
            >
              <Text style={[styles.clearBtnText, { color: colors.error }]}>Clear</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    borderRadius: BorderRadius.xl,
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.lg,
    borderWidth: 1,
    ...Shadows.card,
  },
  contentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  leftSection: {
    flex: 1,
    marginRight: Spacing.md,
  },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.xs + 2,
    marginBottom: 4,
  },
  targetDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  label: {
    ...Typography.labelMd,
    fontWeight: '600',
    fontSize: 12,
    letterSpacing: 0.5,
    textTransform: 'uppercase',
  },
  destinationText: {
    ...Typography.titleLg,
    fontSize: 17,
    fontWeight: '700',
    lineHeight: 22,
  },
  secondaryText: {
    ...Typography.bodySm,
    fontWeight: '600',
    marginTop: 4,
  },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  actionBtn: {
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm + 1,
    borderRadius: BorderRadius.full,
    minWidth: 72,
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionBtnText: {
    ...Typography.labelLg,
    fontWeight: '700',
  },
  clearBtn: {
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm + 1,
    borderRadius: BorderRadius.full,
    alignItems: 'center',
    justifyContent: 'center',
  },
  clearBtnText: {
    ...Typography.labelLg,
    fontWeight: '600',
  },
});
