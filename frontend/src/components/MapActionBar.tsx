import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
import {
  Animated,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { useTheme } from '../utils/theme';
import { BorderRadius, Shadows } from '../utils/tokens';
import AppIcon from './AppIcon';
import { useTapGuard } from '../hooks/useTapGuard';
import {
  loadNavyDarkMapStyle,
  navyDarkMapStyleNow,
  type MapStyleSpec,
} from '../utils/darkMapStyle';

// A drive can start in a dead spot: keep trying for the navy map.
const NAVY_RETRY_MS = 30_000;

// ── Basemap styles ──────────────────────────────────────────────────
// OpenFreeMap style options. The app theme decides by default
// (dark map in dark theme, light "liberty" map otherwise) and a
// theme switch always re-syncs the map. The layers button is a
// temporary override for the current session/drive only — it is
// never persisted, so it cannot fight the theme on the next drive.
export const MAP_STYLE_OPTIONS = [
  { id: 'dark', label: 'Dark', thumb: ['#2A3448', '#0B1220'] },
  { id: 'liberty', label: 'Light', thumb: ['#F5F1E4', '#D9EAD3'] },
  { id: 'positron', label: 'Mono', thumb: ['#F3F4F6', '#CBD5E1'] },
  { id: 'bright', label: 'Bright', thumb: ['#FFF0B8', '#BFE0FF'] },
] as const;

export type MapStyleId = (typeof MAP_STYLE_OPTIONS)[number]['id'];

/** Legacy key (pre theme-sync). No longer read or written. */
export const MAP_STYLE_STORAGE_KEY = 'pd.mapStyle.v1';

/** Cycle order for the layers button: Dark → Light → Mono → Bright. */
export const MAP_STYLE_CYCLE_ORDER: readonly MapStyleId[] = MAP_STYLE_OPTIONS.map(
  (s) => s.id
);

/** Next style in the cycle; unknown ids restart at Dark. Pure. */
export function nextMapStyleId(currentId: string): MapStyleId {
  const idx = MAP_STYLE_CYCLE_ORDER.indexOf(currentId as MapStyleId);
  return MAP_STYLE_CYCLE_ORDER[(idx + 1) % MAP_STYLE_CYCLE_ORDER.length];
}

/**
 * Attribution pill colours keyed to the BASEMAP, not the app
 * theme: Dark tiles need light text on a dark pill; Light/Mono/
 * Bright tiles need dark text on a light pill. The old fixed
 * dark pill + outline text hid/clashed on light maps (PR #45).
 * Attribution itself is a licence requirement — never remove.
 */
export function attributionColorsForStyle(styleId: string): {
  backgroundColor: string;
  color: string;
} {
  return styleId === 'dark'
    ? { backgroundColor: 'rgba(10,14,24,0.45)', color: 'rgba(255,255,255,0.75)' }
    : { backgroundColor: 'rgba(255,255,255,0.55)', color: 'rgba(30,41,59,0.75)' };
}

export function mapStyleLabel(id: string): string {
  return MAP_STYLE_OPTIONS.find((s) => s.id === id)?.label ?? id;
}

/**
 * Shared map-style state for every screen that shows a DriveMap, so
 * the style pick (and its persistence) behaves identically on the
 * drive screen and the destination preview.
 */
/** Pure resolver: theme wins unless a same-theme session override exists. */
export function resolveMapStyleId(
  isDark: boolean,
  override: { id: MapStyleId; isDark: boolean } | null
): MapStyleId {
  if (override && override.isDark === isDark) return override.id;
  return isDark ? 'dark' : 'liberty';
}

/**
 * Shared map-style state for every screen that shows a DriveMap.
 * Theme-synced always; layers cycle = session-only override that
 * a theme switch (or a fresh mount / new drive) clears.
 * Perf: no AsyncStorage read/write on this path any more.
 */
export function useMapStyle(isDark: boolean): {
  activeMapStyle: (typeof MAP_STYLE_OPTIONS)[number];
  /** Style URL, or the recoloured navy style object for Dark. */
  activeMapStyleUrl: string | MapStyleSpec;
  selectMapStyle: (id: string) => void;
  cycleMapStyle: () => MapStyleId;
} {
  const [override, setOverride] = useState<{ id: MapStyleId; isDark: boolean } | null>(null);
  // Theme switch clears any manual override so map follows theme.
  const prevIsDarkRef = useRef(isDark);
  useEffect(() => {
    if (prevIsDarkRef.current !== isDark) {
      prevIsDarkRef.current = isDark;
      setOverride(null);
    }
  }, [isDark]);
  const activeId = resolveMapStyleId(isDark, override);
  const activeMapStyle =
    MAP_STYLE_OPTIONS.find((s) => s.id === activeId) ?? MAP_STYLE_OPTIONS[0];
  const selectMapStyle = useCallback(
    (id: string) => {
      if (!MAP_STYLE_OPTIONS.some((s) => s.id === id)) return;
      setOverride({ id: id as MapStyleId, isDark });
      Haptics.selectionAsync().catch(() => {});
    },
    [isDark]
  );
  const cycleMapStyle = useCallback((): MapStyleId => {
    const next = nextMapStyleId(activeMapStyle.id);
    selectMapStyle(next);
    return next;
  }, [activeMapStyle.id, selectMapStyle]);
  // Dark = navy recoloured style (mockup 3), fetched once per
  // session; until it lands (or if it fails) the stock dark URL
  // is used, so the map never waits on this.
  const [navyDark, setNavyDark] = useState<MapStyleSpec | null>(navyDarkMapStyleNow);
  useEffect(() => {
    if (activeMapStyle.id !== 'dark' || navyDark) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tryLoad = () => {
      void loadNavyDarkMapStyle().then((style) => {
        if (!alive) return;
        if (style) setNavyDark(style);
        else timer = setTimeout(tryLoad, NAVY_RETRY_MS);
      });
    };
    tryLoad();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [activeMapStyle.id, navyDark]);
  return {
    activeMapStyle,
    activeMapStyleUrl:
      activeMapStyle.id === 'dark' && navyDark
        ? navyDark
        : `https://tiles.openfreemap.org/styles/${activeMapStyle.id}`,
    selectMapStyle,
    cycleMapStyle,
  };
}

export interface MapActionBarProps {
  /** Currently selected basemap style id (see MAP_STYLE_OPTIONS). */
  activeMapStyleId: string;
  /** Advance to the next style; returns the new id for the toast. */
  onCycleMapStyle: () => string;
  onRecenter: () => void;
  /** External-maps escape hatch; null renders the button dimmed and
   *  disabled (no target yet) so the bar never changes shape. */
  onOpenExternalMaps?: (() => void) | null;
}

/**
 * Design A1 (user pick, 2026-12-14): one vertical pill, exactly
 * three round 44dp buttons — layers (tap cycles the basemap style
 * Dark → Light → Mono → Bright, name flashes as a toast), external
 * maps (a proper visible button, no longer buried in a panel), and
 * recenter. The old style panel is deleted; partner actions live in
 * PartnerActionSheet, opened from the partner puck/card.
 */
function MapActionBar({
  activeMapStyleId,
  onCycleMapStyle,
  onRecenter,
  onOpenExternalMaps,
}: MapActionBarProps): React.ReactElement {
  const { colors, isDark } = useTheme();
  const surface = isDark ? 'rgba(15, 23, 42, 0.94)' : 'rgba(255, 255, 255, 0.96)';
  const activeLabel = mapStyleLabel(activeMapStyleId);

  // Theme-name toast: fades/slides in on cycle, auto-hides. Native
  // driver only; rapid taps restart the timer, never stack toasts.
  const [toastLabel, setToastLabel] = useState<string | null>(null);
  const toastAnim = useRef(new Animated.Value(0)).current;
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (toastTimer.current) clearTimeout(toastTimer.current);
    },
    []
  );

  // PR-4: short cooldowns — an accidental double-tap must not skip
  // a basemap style, open external maps twice, or restart the
  // recenter camera flight; deliberate cycling (taps >220ms apart)
  // still works.
  const tapGuard = useTapGuard();
  const handleCycle = useCallback(() => {
    if (!tapGuard.tryAcquire('map-layers', 220)) return;
    const nextId = onCycleMapStyle();
    setToastLabel(mapStyleLabel(nextId));
    toastAnim.stopAnimation();
    Animated.timing(toastAnim, {
      toValue: 1,
      duration: 160,
      useNativeDriver: true,
    }).start();
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => {
      Animated.timing(toastAnim, {
        toValue: 0,
        duration: 240,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished) setToastLabel(null);
      });
    }, 1300);
  }, [onCycleMapStyle, toastAnim, tapGuard]);

  return (
    <>
      {toastLabel && (
        <Animated.View
          pointerEvents="none"
          style={[
            styles.toast,
            {
              backgroundColor: surface,
              borderColor: colors.line,
              opacity: toastAnim,
              transform: [
                {
                  translateY: toastAnim.interpolate({
                    inputRange: [0, 1],
                    outputRange: [-6, 0],
                  }),
                },
              ],
            },
          ]}
        >
          <AppIcon name="layers" size={14} color={colors.cobalt} />
          <Text style={[styles.toastText, { color: colors.onSurface }]}>{toastLabel}</Text>
        </Animated.View>
      )}

      <View style={[styles.bar, { backgroundColor: surface, borderColor: colors.line }]}>
        <TouchableOpacity
          style={[styles.barBtn, tapGuard.isBusy('map-layers') && styles.barBtnDisabled]}
          disabled={tapGuard.isBusy('map-layers')}
          onPress={handleCycle}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel={`Map style ${activeLabel}. Tap to change.`}
          accessibilityHint="Cycles Dark, Light, Mono and Bright map styles"
        >
          <AppIcon name="layers" size={20} color={colors.onSurface} />
        </TouchableOpacity>
        <View style={[styles.barDivider, { backgroundColor: colors.line }]} />
        <TouchableOpacity
          style={[styles.barBtn, (!onOpenExternalMaps || tapGuard.isBusy('external-maps')) && styles.barBtnDisabled]}
          onPress={
            onOpenExternalMaps
              ? () => {
                  if (tapGuard.tryAcquire('external-maps', 1500)) onOpenExternalMaps();
                }
              : undefined
          }
          disabled={!onOpenExternalMaps || tapGuard.isBusy('external-maps')}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityState={{ disabled: !onOpenExternalMaps || tapGuard.isBusy('external-maps') }}
          accessibilityLabel="Open turn-by-turn navigation in external maps"
        >
          <AppIcon
            name="external-link"
            size={20}
            color={onOpenExternalMaps && !tapGuard.isBusy('external-maps') ? colors.onSurface : colors.muted}
          />
        </TouchableOpacity>
        <View style={[styles.barDivider, { backgroundColor: colors.line }]} />
        <TouchableOpacity
          style={[styles.barBtn, tapGuard.isBusy('map-recenter') && styles.barBtnDisabled]}
          disabled={tapGuard.isBusy('map-recenter')}
          onPress={() => {
            if (tapGuard.tryAcquire('map-recenter', 350)) onRecenter();
          }}
          activeOpacity={0.8}
          accessibilityRole="button"
          accessibilityLabel="Recenter map bounds"
        >
          <AppIcon name="recenter" size={20} color={colors.onSurface} />
        </TouchableOpacity>
      </View>
    </>
  );
}

export interface PartnerActionSheetProps {
  open: boolean;
  onClose: () => void;
  partnerName?: string;
  statusLine?: string;
  partnerMapMode?: 'none' | 'theirs' | 'meet';
  /** False renders the row dimmed; tapping still explains why. */
  meetAvailable?: boolean;
  theirsAvailable?: boolean;
  onNavigateToPartner: () => void;
  onTheirRoute: () => void;
}

/**
 * Partner actions, formerly rows inside the deleted map panel: a
 * small bottom sheet opened by tapping the partner puck or partner
 * card. Same handlers, same amber/teal semantics, same dimmed-but-
 * tappable unavailable rows (the handler explains why).
 */
function PartnerActionSheet({
  open,
  onClose,
  partnerName,
  statusLine,
  partnerMapMode = 'none',
  meetAvailable = true,
  theirsAvailable = true,
  onNavigateToPartner,
  onTheirRoute,
}: PartnerActionSheetProps): React.ReactElement | null {
  const { colors, isDark } = useTheme();
  const [mounted, setMounted] = useState(open);
  const progress = useRef(new Animated.Value(open ? 1 : 0)).current;

  useEffect(() => {
    if (open) {
      setMounted(true);
      progress.stopAnimation();
      Animated.spring(progress, {
        toValue: 1,
        tension: 170,
        friction: 20,
        useNativeDriver: true,
      }).start();
    } else if (mounted) {
      progress.stopAnimation();
      Animated.timing(progress, {
        toValue: 0,
        duration: 180,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished) setMounted(false);
      });
    }
    // mounted is read for the close branch only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, progress]);

  if (!mounted) return null;

  const name = partnerName || 'partner';
  return (
    <>
      <Animated.View
        style={[styles.sheetBackdrop, { opacity: progress }]}
        pointerEvents={open ? 'auto' : 'none'}
      >
        <TouchableOpacity
          style={StyleSheet.absoluteFill}
          activeOpacity={1}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close partner options"
        />
      </Animated.View>
      <Animated.View
        pointerEvents={open ? 'auto' : 'none'}
        style={[
          styles.sheet,
          {
            backgroundColor: isDark ? 'rgba(15, 23, 42, 0.98)' : 'rgba(255, 255, 255, 0.98)',
            borderColor: colors.line,
            opacity: progress,
            transform: [
              {
                translateY: progress.interpolate({
                  inputRange: [0, 1],
                  outputRange: [28, 0],
                }),
              },
            ],
          },
        ]}
      >
        <View style={[styles.grabHandle, { backgroundColor: colors.line }]} />
        <View style={styles.sheetHeader}>
          <AppIcon name="partner" size={18} color={colors.cobalt} />
          <View style={styles.sheetTitleBox}>
            <Text style={[styles.sheetTitle, { color: colors.onSurface }]} numberOfLines={1}>
              {name}
            </Text>
            {statusLine ? (
              <Text
                style={[styles.sheetStatus, { color: colors.onSurfaceVariant }]}
                numberOfLines={1}
              >
                {statusLine}
              </Text>
            ) : null}
          </View>
          <TouchableOpacity
            onPress={onClose}
            style={styles.sheetCloseBtn}
            hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
            accessibilityRole="button"
            accessibilityLabel="Close partner options"
          >
            <AppIcon name="close" size={16} color={colors.onSurfaceVariant} />
          </TouchableOpacity>
        </View>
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
            partnerMapMode === 'meet' ? 'Exit meet mode' : `Navigate to ${name}`
          }
        >
          <AppIcon name="navigate" size={16} color="#F59E0B" />
          <Text style={[styles.partnerRowText, { color: colors.onSurface }]} numberOfLines={1}>
            {partnerMapMode === 'meet' ? 'Exit meet mode' : `Navigate to ${name}`}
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
              ? `Hide ${name}'s route`
              : `Show ${name}'s route to the destination`
          }
        >
          <AppIcon name="route" size={16} color="#2DD4A7" />
          <Text style={[styles.partnerRowText, { color: colors.onSurface }]} numberOfLines={1}>
            {partnerMapMode === 'theirs' ? 'Hide their route' : 'Their route'}
          </Text>
        </TouchableOpacity>
      </Animated.View>
    </>
  );
}

export const MemoPartnerActionSheet = memo(PartnerActionSheet);
export default memo(MapActionBar);

const styles = StyleSheet.create({
  bar: {
    position: 'absolute',
    top: 14,
    right: 14,
    width: 52,
    borderRadius: 26,
    borderWidth: 1,
    alignItems: 'center',
    paddingVertical: 4,
    zIndex: 41,
    elevation: 12,
    ...Shadows.card,
  },
  barBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  barBtnDisabled: {
    opacity: 0.45,
  },
  barDivider: {
    width: 24,
    height: 1,
    opacity: 0.6,
    marginVertical: 2,
  },
  toast: {
    position: 'absolute',
    top: 14,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1,
    zIndex: 42,
    elevation: 13,
    ...Shadows.card,
  },
  toastText: {
    fontSize: 13,
    fontWeight: '700',
  },
  sheetBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(4, 8, 20, 0.35)',
    zIndex: 44,
    elevation: 14,
  },
  sheet: {
    position: 'absolute',
    left: 14,
    right: 14,
    bottom: 14,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    padding: 14,
    zIndex: 45,
    elevation: 15,
    ...Shadows.card,
  },
  grabHandle: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: 2,
    marginBottom: 10,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginBottom: 12,
  },
  sheetTitleBox: {
    flex: 1,
  },
  sheetStatus: {
    fontSize: 13,
    marginTop: 2,
  },
  sheetTitle: {
    fontSize: 16,
    fontWeight: '800',
  },
  sheetCloseBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  partnerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    minHeight: 48,
    borderRadius: 12,
    marginBottom: 8,
  },
  partnerRowText: {
    fontSize: 14,
    fontWeight: '700',
    flexShrink: 1,
  },
});
