import React, { useState, useRef, useCallback, useEffect } from 'react';
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  FlatList,
  BackHandler,
  Keyboard,
  Platform,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { searchPlaces, searchHadTrouble, GeocodingResult } from '../services/geocodingService';
import { DestinationData } from '../context/AppContext';
import { useKeyboardHeight } from '../utils/useKeyboardHeight';
import AppIcon from './AppIcon';
import { useTapGuard } from '../hooks/useTapGuard';
import {
  SHARED_DESTINATION_CLEAR_COPY,
  SHARED_DESTINATION_COPY,
} from '../utils/groupSemantics';

interface DestinationModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSelect: (dest: DestinationData) => void;
  onClear: () => void;
  currentDestination?: DestinationData | null;
  /** Used to bias place search towards the driver's area (avoids same-named places elsewhere). */
  userLocation?: { latitude: number; longitude: number } | null;
}

export default function DestinationModal({
  isOpen,
  onClose,
  onSelect,
  onClear,
  currentDestination,
  userLocation,
}: DestinationModalProps): React.ReactElement | null {
  const { colors, isDark } = useTheme();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const { keyboardHeight } = useKeyboardHeight();

  // PR-4: one destination intent per open — a double-tapped row
  // (or row + Clear) fires onSelect/onClear exactly once. Reset
  // each time the sheet opens.
  const intentGuard = useTapGuard();
  const [query, setQuery] = useState('');
  // Clear is a group action: inline confirm inside this sheet,
  // never a second stacked modal.
  const [confirmingClear, setConfirmingClear] = useState(false);
  const [results, setResults] = useState<GeocodingResult[]>([]);
  const [searching, setSearching] = useState(false);

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const userLocationRef = useRef(userLocation);
  userLocationRef.current = userLocation;
  const searchRequestIdRef = useRef(0);
  const isMountedRef = useRef(true);
  const inputRef = useRef<TextInput | null>(null);
  const focusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      if (debounceRef.current) clearTimeout(debounceRef.current);
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
    };
  }, []);

  const resetIntentGuard = intentGuard.reset;
  // Reset state on close & focus input cleanly when opened in-window
  useEffect(() => {
    if (!isOpen) {
      resetIntentGuard('destination-intent');
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      searchRequestIdRef.current++;
      setQuery('');
      setResults([]);
      setSearching(false);
      setConfirmingClear(false);
      return;
    }

    if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
    focusTimerRef.current = setTimeout(() => {
      if (isMountedRef.current) {
        inputRef.current?.focus();
      }
    }, 80);

    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      Keyboard.dismiss();
      onClose();
      return true;
    });
    return () => {
      sub.remove();
      if (focusTimerRef.current) clearTimeout(focusTimerRef.current);
    };
  }, [isOpen, onClose, resetIntentGuard]);

  // ── Debounced Search with Race Condition Protection ───────────
  const handleQueryChange = useCallback((text: string) => {
    setQuery(text);
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }

    if (text.trim().length < 2) {
      searchRequestIdRef.current++;
      setResults([]);
      setSearching(false);
      return;
    }

    setSearching(true);
    const reqId = ++searchRequestIdRef.current;

    debounceRef.current = setTimeout(async () => {
      try {
        const places = await searchPlaces(text, userLocationRef.current ?? null);
        if (!isMountedRef.current || reqId !== searchRequestIdRef.current) {
          return;
        }
        setResults(places);
      } catch {
        if (isMountedRef.current && reqId === searchRequestIdRef.current) {
          setResults([]);
        }
      } finally {
        if (isMountedRef.current && reqId === searchRequestIdRef.current) {
          setSearching(false);
        }
      }
    }, 180);
  }, []);

  const handleSelect = useCallback(
    (place: GeocodingResult) => {
      if (!intentGuard.tryAcquire('destination-intent')) return;
      setQuery('');
      setResults([]);
      Keyboard.dismiss();
      onSelect({ name: place.name, lat: place.lat, lng: place.lng });
      onClose();
    },
    [onSelect, onClose, intentGuard]
  );

  const handleClear = useCallback(() => {
    if (!intentGuard.tryAcquire('destination-intent')) return;
    setQuery('');
    setResults([]);
    Keyboard.dismiss();
    onClear();
    onClose();
  }, [onClear, onClose, intentGuard]);

  const handleClose = useCallback(() => {
    setConfirmingClear(false);
    Keyboard.dismiss();
    onClose();
  }, [onClose]);

  if (!isOpen) return null;

  const availableSheetHeight = Math.max(320, windowHeight - insets.top - 48);

  return (
    <View style={styles.overlayRoot} pointerEvents="box-none">
      {/* Same measured-lift approach as StatusSheet: pad the backdrop by
          the actual keyboard height (edge-to-edge builds get no window
          resize, and a behavior-less KeyboardAvoidingView is a plain View). */}
      <View style={[styles.backdrop, { paddingBottom: keyboardHeight }]}>
        <TouchableOpacity
          style={styles.backdropDismiss}
          activeOpacity={1}
          onPress={handleClose}
        />

        <View
          style={[
            styles.sheetCard,
            {
              backgroundColor: colors.surface,
              borderColor: colors.divider,
              maxHeight: availableSheetHeight,
              paddingBottom: Math.max(insets.bottom + Spacing.sm, Spacing.lg),
            },
          ]}
        >
          {/* Header */}
          <View style={styles.header}>
            <View style={styles.headerTitleContainer}>
              <Text style={[styles.title, { color: colors.onSurface }]}>
                Set Destination
              </Text>
              <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
                {SHARED_DESTINATION_COPY}
              </Text>
            </View>
            <TouchableOpacity
              onPress={handleClose}
              style={[
                styles.closeBtn,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainerHigh
                    : colors.surfaceContainer,
                },
              ]}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              accessibilityRole="button"
              accessibilityLabel="Close destination search"
            >
              <AppIcon name="close" size={18} color={colors.outline} />
            </TouchableOpacity>
          </View>

          {/* Search Input (Always anchored and visible) */}
          <View style={styles.searchBox}>
            <TextInput
              ref={inputRef}
              style={[
                styles.input,
                {
                  backgroundColor: colors.inputBg,
                  color: colors.onSurface,
                  borderColor: colors.divider,
                },
              ]}
              placeholder="Search landmark, place, or city..."
              placeholderTextColor={colors.outline}
              value={query}
              onChangeText={handleQueryChange}
              autoCapitalize="words"
              returnKeyType="search"
              showSoftInputOnFocus
              accessibilityLabel="Search destination"
            />
            {searching ? (
              <ActivityIndicator
                style={styles.spinner}
                color={colors.primary}
                size="small"
              />
            ) : query.length > 0 ? (
              <TouchableOpacity
                onPress={() => handleQueryChange('')}
                style={styles.clearInputBtn}
                accessibilityRole="button"
                accessibilityLabel="Clear search text"
              >
                <AppIcon name="close" size={16} color={colors.outline} />
              </TouchableOpacity>
            ) : null}
          </View>

          {/* Current destination info if set (condensed when keyboard open) */}
          {currentDestination && !query && (
            <View
              style={[
                styles.currentBox,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainerLow
                    : colors.surfaceContainerLowest,
                  borderColor: colors.divider,
                },
              ]}
            >
              <View style={[styles.dotMarker, { backgroundColor: colors.primary }]} />
              <View style={styles.currentTextContainer}>
                <Text
                  style={[styles.currentLabel, { color: colors.onSurfaceVariant }]}
                >
                  Current:
                </Text>
                <Text
                  style={[styles.currentName, { color: colors.onSurface }]}
                  numberOfLines={1}
                >
                  {currentDestination.name}
                </Text>
              </View>
              <TouchableOpacity
                onPress={() => setConfirmingClear(true)}
                disabled={intentGuard.isBusy('destination-intent')}
                style={[styles.clearMiniBtn, intentGuard.isBusy('destination-intent') && { opacity: 0.55 }]}
                accessibilityRole="button"
                accessibilityLabel="Clear current destination"
              >
                <Text style={[styles.clearMiniText, { color: colors.error }]}>
                  Clear
                </Text>
              </TouchableOpacity>
            </View>
          )}

          {confirmingClear && currentDestination ? (
            <View
              style={[
                styles.confirmClearBox,
                {
                  backgroundColor: isDark
                    ? 'rgba(239, 68, 68, 0.12)'
                    : 'rgba(239, 68, 68, 0.08)',
                  borderColor: colors.error,
                },
              ]}
            >
              <Text
                style={[styles.confirmClearText, { color: colors.onSurface }]}
              >
                {SHARED_DESTINATION_CLEAR_COPY}
              </Text>
              <View style={styles.confirmClearActions}>
                <TouchableOpacity
                  onPress={() => setConfirmingClear(false)}
                  style={styles.confirmKeepBtn}
                  accessibilityRole="button"
                  accessibilityLabel="Keep destination"
                >
                  <Text
                    style={[
                      styles.confirmKeepText,
                      { color: colors.onSurface },
                    ]}
                  >
                    Keep it
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={handleClear}
                  style={[
                    styles.confirmClearBtn,
                    { backgroundColor: colors.error },
                  ]}
                  accessibilityRole="button"
                  accessibilityLabel="Clear destination for everyone"
                >
                  <Text style={styles.confirmClearBtnText}>
                    Clear for everyone
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : null}

          {/* Results List */}
          {results.length > 0 ? (
            <FlatList
              data={results}
              keyExtractor={(item) => `${item.lat}-${item.lng}`}
              keyboardShouldPersistTaps="always"
              showsVerticalScrollIndicator={true}
              renderItem={({ item }) => (
                <TouchableOpacity
                  style={[
                    styles.resultItem,
                    { borderBottomColor: colors.divider },
                    intentGuard.isBusy('destination-intent') && { opacity: 0.55 },
                  ]}
                  disabled={intentGuard.isBusy('destination-intent')}
                  onPress={() => handleSelect(item)}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel={`Select destination ${item.name}`}
                >
                  <View style={styles.resultRow}>
                    <View style={[styles.dotMarkerSm, { backgroundColor: colors.outline }]} />
                    <View style={styles.resultText}>
                      <Text
                        style={[styles.resultName, { color: colors.onSurface }]}
                        numberOfLines={1}
                      >
                        {item.name}
                      </Text>
                      <Text
                        style={[
                          styles.resultFull,
                          { color: colors.onSurfaceVariant },
                        ]}
                        numberOfLines={1}
                      >
                        {item.displayName}
                      </Text>
                    </View>
                  </View>
                </TouchableOpacity>
              )}
              style={styles.list}
            />
          ) : query.trim().length >= 2 && !searching ? (
            <View style={styles.emptyContainer}>
              <Text
                style={[styles.emptyText, { color: colors.onSurfaceVariant }]}
              >
                {searchHadTrouble()
                  ? 'Search is having trouble right now. Try the full name, or try again in a moment.'
                  : `No places found for "${query}"`}
              </Text>
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlayRoot: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 1000,
    elevation: 24,
  },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    justifyContent: 'flex-end',
  },
  backdropDismiss: {
    flex: 1,
  },
  sheetCard: {
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    borderTopWidth: 1,
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.lg,
    ...Shadows.card,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: Spacing.md,
  },
  headerTitleContainer: {
    flex: 1,
    marginRight: Spacing.sm,
  },
  title: {
    ...Typography.titleLg,
    fontSize: 18,
    fontWeight: '800',
  },
  subtitle: {
    ...Typography.bodySm,
    fontSize: 12,
    marginTop: 1,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeIcon: {
    fontSize: 14,
    fontWeight: '700',
  },
  searchBox: {
    position: 'relative',
    marginBottom: Spacing.sm,
  },
  input: {
    ...Typography.bodyLg,
    borderRadius: BorderRadius.lg,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm + 4,
    borderWidth: 1,
    paddingRight: 44,
  },
  spinner: {
    position: 'absolute',
    right: Spacing.md,
    top: '50%',
    transform: [{ translateY: -10 }],
  },
  clearInputBtn: {
    position: 'absolute',
    right: Spacing.sm,
    top: '50%',
    transform: [{ translateY: -12 }],
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  clearInputIcon: {
    fontSize: 13,
    fontWeight: '700',
  },
  currentBox: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.xs + 2,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    marginBottom: Spacing.xs,
  },
  dotMarker: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginRight: Spacing.xs + 2,
  },
  dotMarkerSm: {
    width: 6,
    height: 6,
    borderRadius: 3,
    marginRight: Spacing.md,
  },
  currentTextContainer: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  currentLabel: {
    ...Typography.labelMd,
    fontSize: 11,
    fontWeight: '600',
  },
  currentName: {
    ...Typography.bodySm,
    fontSize: 12,
    fontWeight: '700',
    flex: 1,
  },
  clearMiniBtn: {
    paddingHorizontal: Spacing.sm,
    paddingVertical: 2,
  },
  clearMiniText: {
    ...Typography.labelMd,
    fontSize: 11,
    fontWeight: '700',
  },
  list: {
    flexGrow: 0,
    flexShrink: 1,
  },
  resultItem: {
    paddingVertical: Spacing.sm + 2,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  resultRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  resultPin: {
    fontSize: 16,
    marginRight: Spacing.md,
  },
  resultText: {
    flex: 1,
  },
  resultName: {
    ...Typography.bodyMd,
    fontSize: 14,
    fontWeight: '700',
  },
  resultFull: {
    ...Typography.bodySm,
    fontSize: 11,
    marginTop: 1,
  },
  emptyContainer: {
    paddingVertical: Spacing.lg,
    alignItems: 'center',
  },
  emptyText: {
    ...Typography.bodySm,
  },
  confirmClearBox: {
    borderWidth: 1,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
    marginTop: Spacing.sm,
  },
  confirmClearText: {
    ...Typography.bodyMd,
    fontSize: 14,
    fontWeight: '700',
    marginBottom: Spacing.sm,
  },
  confirmClearActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: Spacing.sm,
  },
  confirmKeepBtn: {
    paddingHorizontal: Spacing.md,
    paddingVertical: 8,
  },
  confirmKeepText: {
    ...Typography.bodyMd,
    fontSize: 14,
    fontWeight: '700',
  },
  confirmClearBtn: {
    paddingHorizontal: Spacing.md,
    paddingVertical: 8,
    borderRadius: BorderRadius.md,
  },
  confirmClearBtnText: {
    ...Typography.bodyMd,
    fontSize: 14,
    fontWeight: '800',
    color: '#FFFFFF',
  },
});
