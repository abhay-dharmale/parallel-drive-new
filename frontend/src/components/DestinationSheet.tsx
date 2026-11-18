import React, { useRef, useCallback, useState, useEffect } from 'react';
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';
import BottomSheet, {
  BottomSheetView,
  BottomSheetBackdrop,
  BottomSheetFlatList,
} from '@gorhom/bottom-sheet';
import type { BottomSheetBackdropProps } from '@gorhom/bottom-sheet';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import { searchPlaces, GeocodingResult } from '../services/geocodingService';
import { DestinationData } from '../context/AppContext';
import AppIcon from './AppIcon';

interface DestinationSheetProps {
  isOpen: boolean;
  onClose: () => void;
  onSelect: (dest: DestinationData) => void;
  onClear: () => void;
}

export default function DestinationSheet({
  isOpen,
  onClose,
  onSelect,
  onClear,
}: DestinationSheetProps): React.ReactElement {
  const { colors, isDark } = useTheme();
  const sheetRef = useRef<BottomSheet>(null);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<GeocodingResult[]>([]);
  const [searching, setSearching] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (isOpen) {
      sheetRef.current?.expand();
    } else {
      sheetRef.current?.close();
    }
  }, [isOpen]);

  const handleQueryChange = useCallback((text: string) => {
    setQuery(text);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (text.trim().length < 2) {
      setResults([]);
      return;
    }
    debounceRef.current = setTimeout(async () => {
      setSearching(true);
      const places = await searchPlaces(text);
      setResults(places);
      setSearching(false);
    }, 350);
  }, []);

  const handleSelect = useCallback(
    (place: GeocodingResult) => {
      setQuery('');
      onSelect({
        name: place.name,
        lat: place.lat,
        lng: place.lng,
      });
      onClose();
    },
    [onSelect, onClose]
  );

  const renderBackdrop = useCallback(
    (props: BottomSheetBackdropProps) => (
      <BottomSheetBackdrop
        {...props}
        disappearsOnIndex={-1}
        appearsOnIndex={0}
        opacity={0.5}
        pressBehavior="close"
      />
    ),
    []
  );

  const renderResultItem = useCallback(
    ({ item }: { item: GeocodingResult }) => (
      <TouchableOpacity
        style={styles.resultItem}
        onPress={() => handleSelect(item)}
        activeOpacity={0.7}
        accessibilityRole="button"
        accessibilityLabel={`Select ${item.name}`}
      >
        <Text style={[styles.resultName, { color: colors.ink }]}>{item.name}</Text>
        {item.displayName ? (
          <Text style={[styles.resultFull, { color: colors.muted }]} numberOfLines={1}>
            {item.displayName}
          </Text>
        ) : null}
      </TouchableOpacity>
    ),
    [handleSelect, colors]
  );

  return (
    <BottomSheet
      ref={sheetRef}
      index={-1}
      snapPoints={['55%', '85%']}
      enablePanDownToClose
      backdropComponent={renderBackdrop}
      backgroundStyle={{ backgroundColor: isDark ? colors.surface : colors.background }}
      handleIndicatorStyle={{ backgroundColor: colors.outlineVariant }}
      onClose={onClose}
    >
      <BottomSheetView style={styles.header}>
        <Text style={[styles.title, { color: colors.ink }]}>Change Destination</Text>

        {/* Search input */}
        <View style={styles.searchBox}>
          <TextInput
            style={[
              styles.input,
              {
                color: colors.ink,
                backgroundColor: isDark ? colors.surfaceContainer : colors.surfaceContainerLow,
              },
            ]}
            placeholder="Search a new destination..."
            placeholderTextColor={colors.muted}
            value={query}
            onChangeText={handleQueryChange}
            autoCapitalize="words"
            autoFocus
            returnKeyType="search"
            accessibilityLabel="Search for destination"
          />
          {searching && (
            <ActivityIndicator
              style={styles.spinner}
              color={colors.cobalt}
              size="small"
            />
          )}
        </View>
      </BottomSheetView>

      {/* Results — use BottomSheetFlatList for proper scrolling inside sheet */}
      {results.length > 0 ? (
        <BottomSheetFlatList
          data={results}
          keyExtractor={(item) => `${item.lat}-${item.lng}`}
          keyboardShouldPersistTaps="handled"
          removeClippedSubviews
          maxToRenderPerBatch={5}
          renderItem={renderResultItem}
          contentContainerStyle={styles.listContent}
        />
      ) : (
        <BottomSheetView style={styles.footer}>
          <TouchableOpacity
            onPress={onClear}
            style={[styles.clearBtn, { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' }]}
          >
            <AppIcon name="close" size={16} color={colors.error} style={{ marginRight: 6 }} />
            <Text style={[styles.clearText, { color: colors.error }]}>Remove destination</Text>
          </TouchableOpacity>
        </BottomSheetView>
      )}
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  header: {
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.lg,
    paddingBottom: Spacing.md,
    gap: Spacing.md,
  },
  title: { ...Typography.titleLg },
  searchBox: { position: 'relative' },
  input: {
    ...Typography.bodyLg,
    borderRadius: BorderRadius.md,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    paddingRight: 48,
  },
  spinner: {
    position: 'absolute',
    right: Spacing.md,
    top: '50%',
    transform: [{ translateY: -10 }],
  },
  listContent: {
    paddingHorizontal: Spacing.xl,
    paddingBottom: Spacing.xxl,
  },
  resultItem: {
    paddingVertical: Spacing.md,
  },
  resultName: {
    ...Typography.bodyMd,
    fontFamily: 'PlusJakartaSans_600SemiBold',
  },
  resultFull: { ...Typography.bodySm, marginTop: 2 },
  footer: {
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.md,
  },
  clearBtn: {
    alignItems: 'center',
    paddingVertical: Spacing.md,
  },
  clearText: { ...Typography.labelLg },
});
