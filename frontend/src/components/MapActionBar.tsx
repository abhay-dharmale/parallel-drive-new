import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Animated,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Haptics from 'expo-haptics';
import { LinearGradient } from 'expo-linear-gradient';
import { useTheme } from '../utils/theme';
import { BorderRadius, Shadows } from '../utils/tokens';
import AppIcon from './AppIcon';

// ── Basemap styles ──────────────────────────────────────────────────
// OpenFreeMap style filter options. The pick persists across drives
// under the same key the old tap-to-cycle pill used; until the user
// picks one, the theme decides (dark map in dark theme, light
// "liberty" map otherwise).
export const MAP_STYLE_OPTIONS = [
  { id: 'dark', label: 'Dark', thumb: ['#2A3448', '#0B1220'] },
  { id: 'liberty', label: 'Light', thumb: ['#F5F1E4', '#D9EAD3'] },
  { id: 'positron', label: 'Mono', thumb: ['#F3F4F6', '#CBD5E1'] },
  { id: 'bright', label: 'Bright', thumb: ['#FFF0B8', '#BFE0FF'] },
] as const;

export type MapStyleId = (typeof MAP_STYLE_OPTIONS)[number]['id'];

export const MAP_STYLE_STORAGE_KEY = 'pd.mapStyle.v1';

/**
 * Shared map-style state for every screen that shows a DriveMap, so
 * the style pick (and its persistence) behaves identically on the
 * drive screen and the destination preview.
 */
export function useMapStyle(isDark: boolean): {
  activeMapStyle: (typeof MAP_STYLE_OPTIONS)[number];
  activeMapStyleUrl: string;
  selectMapStyle: (id: string) => void;
} {
  const [mapStyleId, setMapStyleId] = useState<string | null>(null);
  useEffect(() => {
    AsyncStorage.getItem(MAP_STYLE_STORAGE_KEY)
      .then((saved) => {
        if (saved && MAP_STYLE_OPTIONS.some((s) => s.id === saved)) {
          setMapStyleId(saved);
        }
      })
      .catch(() => {});
  }, []);
  const activeMapStyle =
    MAP_STYLE_OPTIONS.find((s) => s.id === (mapStyleId ?? (isDark ? 'dark' : 'liberty'))) ??
    MAP_STYLE_OPTIONS[0];
  const selectMapStyle = useCallback((id: string) => {
    if (!MAP_STYLE_OPTIONS.some((s) => s.id === id)) return;
    setMapStyleId(id);
    AsyncStorage.setItem(MAP_STYLE_STORAGE_KEY, id).catch(() => {});
    Haptics.selectionAsync().catch(() => {});
  }, []);
  return {
    activeMapStyle,
    activeMapStyleUrl: `https://tiles.openfreemap.org/styles/${activeMapStyle.id}`,
    selectMapStyle,
  };
}

export interface MapActionBarProps {
  /** Panel open state — controlled by the screen when the partner
   *  puck / partner card must open the same panel (one entry path). */
  panelOpen: boolean;
  onPanelOpenChange: (open: boolean) => void;
  /** Currently selected basemap style id (see MAP_STYLE_OPTIONS). */
  activeMapStyleId: string;
  onSelectMapStyle: (id: string) => void;
  /** Partner rows render only when the partner's location is known. */
  partnerName?: string;
  partnerLocationKnown: boolean;
  partnerMapMode?: 'none' | 'theirs' | 'meet';
  /** False renders the row dimmed; tapping still explains why. */
  meetAvailable?: boolean;
  theirsAvailable?: boolean;
  onNavigateToPartner?: () => void;
  onTheirRoute?: () => void;
  onRecenter: () => void;
  /** External-maps escape hatch; null hides the row (no target yet).
   *  It lives as a small panel row, not a third bar button, so the
   *  bar stays exactly two round buttons. */
  onOpenExternalMaps?: (() => void) | null;
}

/**
 * The one map control cluster (overview mode, top-right): a vertical
 * pill with exactly two round buttons — layers and recenter.
 * Tapping layers springs a panel in beside the bar holding the 2×2
 * basemap style thumbnails, the two partner actions (when the
 * partner's location is known) and a small external-maps row.
 *
 * Panel close behaviour: picking a style keeps the panel open so
 * styles can be compared against the live map; tapping outside,
 * tapping layers again, or picking a partner/external action
 * animates it out.
 */
export default function MapActionBar({
  panelOpen,
  onPanelOpenChange,
  activeMapStyleId,
  onSelectMapStyle,
  partnerName,
  partnerLocationKnown,
  partnerMapMode = 'none',
  meetAvailable = true,
  theirsAvailable = true,
  onNavigateToPartner,
  onTheirRoute,
  onRecenter,
  onOpenExternalMaps,
}: MapActionBarProps): React.ReactElement {
  const { colors, isDark } = useTheme();

  // Mounted through the closing animation, unmounted once it lands.
  const [panelMounted, setPanelMounted] = useState(panelOpen);
  const progress = useRef(new Animated.Value(panelOpen ? 1 : 0)).current;

  useEffect(() => {
    if (panelOpen) {
      setPanelMounted(true);
      progress.stopAnimation();
      Animated.spring(progress, {
        toValue: 1,
        tension: 170,
        friction: 18,
        useNativeDriver: true,
      }).start();
    } else if (panelMounted) {
      progress.stopAnimation();
      Animated.timing(progress, {
        toValue: 0,
        duration: 180,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished) setPanelMounted(false);
      });
    }
    // panelMounted is read for the close branch only; re-running on
    // its change would restart the spring mid-flight.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [panelOpen, progress]);

  const closePanel = useCallback(() => onPanelOpenChange(false), [onPanelOpenChange]);

  const surface = isDark ? 'rgba(15, 23, 42, 0.94)' : 'rgba(255, 255, 255, 0.96)';
  const activeLabel =
    MAP_STYLE_OPTIONS.find((s) => s.id === activeMapStyleId)?.label ?? activeMapStyleId;
  const showPartnerRows = partnerLocationKnown && !!onNavigateToPartner && !!onTheirRoute;

  const panelOpacity = progress;
  const panelTranslateX = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [14, 0],
  });
  const panelScale = progress.interpolate({
    inputRange: [0, 1],
    outputRange: [0.96, 1],
  });

  return (
    <>
      {panelMounted && (
        <TouchableOpacity
          style={styles.backdrop}
          activeOpacity={1}
          onPress={closePanel}
          accessibilityRole="button"
          accessibilityLabel="Close map options"
        />
      )}

      {panelMounted && (
        <Animated.View
          style={[
            styles.panel,
            {
              backgroundColor: surface,
              borderColor: colors.line,
              opacity: panelOpacity,
              transform: [{ translateX: panelTranslateX }, { scale: panelScale }],
            },
          ]}
        >
          <View style={styles.styleGrid}>
            {MAP_STYLE_OPTIONS.map((option) => {
              const selected = option.id === activeMapStyleId;
              return (
                <TouchableOpacity
                  key={option.id}
                  onPress={() => onSelectMapStyle(option.id)}
                  activeOpacity={0.85}
                  style={[
                    styles.styleThumbWrap,
                    {
                      borderColor: selected ? colors.cobalt : colors.line,
                      borderWidth: selected ? 2 : 1,
                    },
                  ]}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`Map style ${option.label}${selected ? ', selected' : ''}`}
                >
                  <LinearGradient
                    colors={option.thumb as unknown as [string, string]}
                    start={{ x: 0, y: 0 }}
                    end={{ x: 1, y: 1 }}
                    style={styles.styleThumb}
                  >
                    {/* Faint "roads" so the thumb reads as a map. */}
                    <View style={[styles.thumbRoad, styles.thumbRoadA]} />
                    <View style={[styles.thumbRoad, styles.thumbRoadB]} />
                    {selected && <View style={styles.thumbSelectedTint} />}
                  </LinearGradient>
                  <Text
                    style={[
                      styles.styleThumbLabel,
                      { color: selected ? colors.cobalt : colors.onSurface },
                    ]}
                  >
                    {option.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>

          {(showPartnerRows || onOpenExternalMaps) && (
            <View style={[styles.divider, { backgroundColor: colors.line }]} />
          )}

          {showPartnerRows && (
            <>
              <TouchableOpacity
                onPress={onNavigateToPartner}
                activeOpacity={0.85}
                style={[
                  styles.partnerRow,
                  {
                    backgroundColor:
                      partnerMapMode === 'meet'
                        ? 'rgba(245, 158, 11, 0.28)'
                        : 'rgba(245, 158, 11, 0.14)',
                    opacity: meetAvailable || partnerMapMode === 'meet' ? 1 : 0.45,
                  },
                ]}
                accessibilityRole="button"
                accessibilityState={{ selected: partnerMapMode === 'meet' }}
                accessibilityLabel={
                  partnerMapMode === 'meet'
                    ? 'Exit meet mode'
                    : `Navigate to ${partnerName || 'partner'}`
                }
              >
                <AppIcon name="navigate" size={15} color="#F59E0B" />
                <Text
                  style={[styles.partnerRowText, { color: colors.onSurface }]}
                  numberOfLines={1}
                >
                  {partnerMapMode === 'meet'
                    ? 'Exit meet mode'
                    : `Navigate to ${partnerName || 'partner'}`}
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={onTheirRoute}
                activeOpacity={0.85}
                style={[
                  styles.partnerRow,
                  {
                    backgroundColor:
                      partnerMapMode === 'theirs'
                        ? 'rgba(45, 212, 167, 0.28)'
                        : 'rgba(45, 212, 167, 0.14)',
                    opacity: theirsAvailable || partnerMapMode === 'theirs' ? 1 : 0.45,
                  },
                ]}
                accessibilityRole="button"
                accessibilityState={{ selected: partnerMapMode === 'theirs' }}
                accessibilityLabel={
                  partnerMapMode === 'theirs'
                    ? `Hide ${partnerName || 'partner'}'s route`
                    : `Show ${partnerName || 'partner'}'s route to the destination`
                }
              >
                <AppIcon name="destination" size={15} color="#2DD4A7" />
                <Text
                  style={[styles.partnerRowText, { color: colors.onSurface }]}
                  numberOfLines={1}
                >
                  {partnerMapMode === 'theirs' ? 'Hide their route' : 'Their route'}
                </Text>
              </TouchableOpacity>
            </>
          )}

          {onOpenExternalMaps && (
            <TouchableOpacity
              onPress={() => {
                closePanel();
                onOpenExternalMaps();
              }}
              activeOpacity={0.85}
              style={styles.externalRow}
              accessibilityRole="button"
              accessibilityLabel="Open turn-by-turn navigation in external maps"
            >
              <AppIcon name="external-link" size={14} color={colors.onSurfaceVariant} />
              <Text style={[styles.externalRowText, { color: colors.onSurfaceVariant }]}>
                Open in external maps
              </Text>
            </TouchableOpacity>
          )}
        </Animated.View>
      )}

      {/* The bar itself: exactly two round buttons. */}
      <View style={[styles.bar, { backgroundColor: surface, borderColor: colors.line }]}>
        <TouchableOpacity
          style={[
            styles.barBtn,
            panelOpen && { backgroundColor: isDark ? 'rgba(77,116,255,0.22)' : 'rgba(27,70,245,0.12)' },
          ]}
          onPress={() => onPanelOpenChange(!panelOpen)}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityState={{ expanded: panelOpen }}
          accessibilityLabel={`Map options. Current style ${activeLabel}.`}
          accessibilityHint="Opens map style and partner options"
        >
          <AppIcon name="layers" size={19} color={panelOpen ? colors.cobalt : colors.onSurface} />
        </TouchableOpacity>
        <View style={[styles.barDivider, { backgroundColor: colors.line }]} />
        <TouchableOpacity
          style={styles.barBtn}
          onPress={onRecenter}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel="Recenter map bounds"
        >
          <AppIcon name="recenter" size={19} color={colors.onSurface} />
        </TouchableOpacity>
      </View>
    </>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 38,
    elevation: 10,
  },
  bar: {
    position: 'absolute',
    top: 14,
    right: 14,
    width: 48,
    borderRadius: 24,
    borderWidth: 1,
    alignItems: 'center',
    paddingVertical: 4,
    zIndex: 41,
    elevation: 12,
    ...Shadows.card,
  },
  barBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
  barDivider: {
    width: 22,
    height: 1,
    opacity: 0.6,
    marginVertical: 2,
  },
  panel: {
    position: 'absolute',
    top: 14,
    right: 74,
    width: 216,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    padding: 10,
    zIndex: 40,
    elevation: 11,
    ...Shadows.card,
  },
  styleGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  styleThumbWrap: {
    width: 94,
    borderRadius: 12,
    overflow: 'hidden',
  },
  styleThumb: {
    height: 36,
    overflow: 'hidden',
  },
  thumbRoad: {
    position: 'absolute',
    backgroundColor: 'rgba(255, 255, 255, 0.55)',
    borderRadius: 2,
  },
  thumbRoadA: {
    left: -6,
    right: 18,
    top: 22,
    height: 5,
    transform: [{ rotate: '-14deg' }],
  },
  thumbRoadB: {
    left: 34,
    top: -6,
    bottom: 8,
    width: 5,
    transform: [{ rotate: '18deg' }],
  },
  thumbSelectedTint: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(27, 70, 245, 0.16)',
  },
  styleThumbLabel: {
    fontSize: 12,
    fontWeight: '700',
    textAlign: 'center',
    paddingVertical: 4,
  },
  divider: {
    height: 1,
    opacity: 0.7,
    marginVertical: 8,
  },
  partnerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    minHeight: 44,
    borderRadius: 12,
    marginBottom: 8,
  },
  partnerRowText: {
    fontSize: 13,
    fontWeight: '700',
    flexShrink: 1,
  },
  externalRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    minHeight: 38,
    borderRadius: 12,
  },
  externalRowText: {
    fontSize: 12,
    fontWeight: '600',
  },
});
