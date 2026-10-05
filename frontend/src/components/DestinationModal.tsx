import React, { useState, useRef, useCallback, useEffect } from 'react';
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  FlatList,
  Modal,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { searchPlaces, GeocodingResult } from '../services/geocodingService';
import { DestinationData } from '../context/AppContext';

interface DestinationModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSelect: (dest: DestinationData) => void;
  onClear: () => void;
  currentDestination?: DestinationData | null;
}

export default function DestinationModal({
  isOpen,
  onClose,
  onSelect,
  onClear,
  currentDestination,
}: DestinationModalProps): React.ReactElement | null {
  const { colors, isDark } = useTheme();
  const insets = useSafeAreaInsets();

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<GeocodingResult[]>([]);
  const [searching, setSearching] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Clear query on close
  useEffect(() => {
    if (!isOpen) {
      setQuery('');
      setResults([]);
      setSearching(false);
    }
  }, [isOpen]);

  const handleQueryChange = useCallback((text: string) => {
    setQuery(text);
    if (debounceRef.current) clearTimeout(debounceRef.current);

    if (text.trim().length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }

    setSearching(true);
    // 250ms sensible mobile debounce
    debounceRef.current = setTimeout(async () => {
      try {
        const places = await searchPlaces(text);
        setResults(places);
      } catch {
        setResults([]);
      } finally {
        setSearching(false);
      }
    }, 250);
  }, []);

  const handleSelect = useCallback(
    (place: GeocodingResult) => {
      setQuery('');
      setResults([]);
      onSelect({ name: place.name, lat: place.lat, lng: place.lng });
      onClose();
    },
    [onSelect, onClose]
  );

  const handleClear = useCallback(() => {
    setQuery('');
    setResults([]);
    onClear();
    onClose();
  }, [onClear, onClose]);

  // If not open, DO NOT render anything into the native view tree
  if (!isOpen) return null;

  return (
    <Modal
      visible={isOpen}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        style={styles.backdrop}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <TouchableOpacity
          style={styles.backdropDismiss}
          activeOpacity={1}
          onPress={onClose}
        />

        <View
          style={[
            styles.sheetCard,
            {
              backgroundColor: colors.surface,
              borderColor: colors.divider,
              paddingBottom: Math.max(insets.bottom + Spacing.md, Spacing.xl),
            },
          ]}
        >
          {/* Header */}
          <View style={styles.header}>
            <View>
              <Text style={[styles.title, { color: colors.onSurface }]}>
                Set Destination
              </Text>
              <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
                Synchronized with your driving partner
              </Text>
            </View>
            <TouchableOpacity
              onPress={onClose}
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
              <Text style={[styles.closeIcon, { color: colors.outline }]}>✕</Text>
            </TouchableOpacity>
          </View>

          {/* Search Input */}
          <View style={styles.searchBox}>
            <TextInput
              style={[
                styles.input,
                {
                  backgroundColor: colors.inputBg,
                  color: colors.onSurface,
                  borderColor: colors.divider,
                },
              ]}
              placeholder="Search city, address, or landmark..."
              placeholderTextColor={colors.outline}
              value={query}
              onChangeText={handleQueryChange}
              autoCapitalize="words"
              autoFocus
              returnKeyType="search"
              accessibilityLabel="Search destination"
            />
            {searching && (
              <ActivityIndicator
                style={styles.spinner}
                color={colors.primary}
                size="small"
              />
            )}
          </View>

          {/* Current destination info if set */}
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
              <Text style={styles.currentIcon}>📍</Text>
              <View style={styles.currentTextContainer}>
                <Text
                  style={[styles.currentLabel, { color: colors.onSurfaceVariant }]}
                >
                  Current Destination
                </Text>
                <Text
                  style={[styles.currentName, { color: colors.onSurface }]}
                  numberOfLines={1}
                >
                  {currentDestination.name}
                </Text>
              </View>
              <TouchableOpacity
                onPress={handleClear}
                style={styles.clearMiniBtn}
                accessibilityRole="button"
                accessibilityLabel="Clear current destination"
              >
                <Text style={[styles.clearMiniText, { color: colors.error }]}>
                  Clear
                </Text>
              </TouchableOpacity>
            </View>
          )}

          {/* Results list */}
          {results.length > 0 ? (
            <FlatList
              data={results}
              keyExtractor={(item) => `${item.lat}-${item.lng}`}
              keyboardShouldPersistTaps="handled"
              renderItem={({ item }) => (
                <TouchableOpacity
                  style={[
                    styles.resultItem,
                    { borderBottomColor: colors.divider },
                  ]}
                  onPress={() => handleSelect(item)}
                  activeOpacity={0.7}
                  accessibilityRole="button"
                  accessibilityLabel={`Select destination ${item.name}`}
                >
                  <View style={styles.resultRow}>
                    <Text style={styles.resultPin}>📍</Text>
                    <View style={styles.resultText}>
                      <Text
                        style={[styles.resultName, { color: colors.onSurface }]}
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
                No places found for &quot;{query}&quot;
              </Text>
            </View>
          ) : null}
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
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
    paddingTop: Spacing.xl,
    maxHeight: '85%',
    ...Shadows.card,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: Spacing.lg,
  },
  title: {
    ...Typography.titleLg,
    fontWeight: '700',
  },
  subtitle: {
    ...Typography.bodySm,
    marginTop: 2,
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
    marginBottom: Spacing.md,
  },
  input: {
    ...Typography.bodyLg,
    borderRadius: BorderRadius.lg,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    borderWidth: 1,
    paddingRight: 48,
  },
  spinner: {
    position: 'absolute',
    right: Spacing.lg,
    top: '50%',
    transform: [{ translateY: -10 }],
  },
  currentBox: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: Spacing.md,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    marginBottom: Spacing.md,
  },
  currentIcon: {
    fontSize: 20,
    marginRight: Spacing.md,
  },
  currentTextContainer: {
    flex: 1,
  },
  currentLabel: {
    ...Typography.labelMd,
    fontSize: 12,
  },
  currentName: {
    ...Typography.titleMd,
    fontSize: 15,
    fontWeight: '600',
    marginTop: 2,
  },
  clearMiniBtn: {
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.xs,
  },
  clearMiniText: {
    ...Typography.labelLg,
    fontWeight: '600',
  },
  list: {
    maxHeight: 280,
  },
  resultItem: {
    paddingVertical: Spacing.md,
    borderBottomWidth: 1,
  },
  resultRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  resultPin: {
    fontSize: 18,
    marginRight: Spacing.md,
  },
  resultText: {
    flex: 1,
  },
  resultName: {
    ...Typography.bodyLg,
    fontWeight: '600',
  },
  resultFull: {
    ...Typography.bodySm,
    marginTop: 2,
  },
  emptyContainer: {
    paddingVertical: Spacing.xxl,
    alignItems: 'center',
  },
  emptyText: {
    ...Typography.bodyMd,
  },
});
