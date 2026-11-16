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
import { Colors, Typography, Spacing, BorderRadius } from '../utils/tokens';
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
      setResults([]);
      onSelect({ name: place.name, lat: place.lat, lng: place.lng });
    },
    [onSelect]
  );

  const renderBackdrop = useCallback(
    (props: BottomSheetBackdropProps) => (
      <BottomSheetBackdrop
        {...props}
        disappearsOnIndex={-1}
        appearsOnIndex={0}
        opacity={0.4}
      />
    ),
    []
  );

  const renderResultItem = useCallback(
    ({ item }: { item: GeocodingResult }) => (
      <TouchableOpacity
        style={styles.resultItem}
        onPress={() => handleSelect(item)}
        activeOpacity={0.75}
      >
        <Text style={styles.resultName}>{item.name}</Text>
        <Text style={styles.resultFull} numberOfLines={1}>
          {item.displayName}
        </Text>
      </TouchableOpacity>
    ),
    [handleSelect]
  );

  return (
    <BottomSheet
      ref={sheetRef}
      index={-1}
      snapPoints={['55%', '85%']}
      enablePanDownToClose
      backdropComponent={renderBackdrop}
      backgroundStyle={styles.sheetBg}
      handleIndicatorStyle={styles.handle}
      onClose={onClose}
    >
      <BottomSheetView style={styles.header}>
        <Text style={styles.title}>Change Destination</Text>

        {/* Search input */}
        <View style={styles.searchBox}>
          <TextInput
            style={styles.input}
            placeholder="Search a new destination..."
            placeholderTextColor={Colors.outline}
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
              color={Colors.primary}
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
            <AppIcon name="close" size={16} color={Colors.error} style={{ marginRight: 6 }} />
            <Text style={styles.clearText}>Remove destination</Text>
          </TouchableOpacity>
        </BottomSheetView>
      )}
    </BottomSheet>
  );
}

const styles = StyleSheet.create({
  sheetBg: { backgroundColor: Colors.background },
  handle: { backgroundColor: Colors.outlineVariant },
  header: {
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.lg,
    paddingBottom: Spacing.md,
    gap: Spacing.md,
  },
  title: { ...Typography.titleLg, color: Colors.onSurface },
  searchBox: { position: 'relative' },
  input: {
    ...Typography.bodyLg,
    color: Colors.onSurface,
    backgroundColor: Colors.surfaceContainerLow,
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
    color: Colors.onSurface,
    fontFamily: 'PlusJakartaSans_600SemiBold',
  },
  resultFull: { ...Typography.bodySm, color: Colors.onSurfaceVariant, marginTop: 2 },
  footer: {
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.md,
  },
  clearBtn: {
    alignItems: 'center',
    paddingVertical: Spacing.md,
  },
  clearText: { ...Typography.labelLg, color: Colors.error },
});
