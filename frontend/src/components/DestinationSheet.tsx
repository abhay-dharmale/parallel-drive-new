import React, { useRef, useCallback, useState, useEffect } from 'react';
import {
  View,
  Text,
  TextInput,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  Modal,
  Pressable,
  FlatList,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Colors, Typography, Spacing, BorderRadius } from '../utils/tokens';
import { searchPlaces, GeocodingResult } from '../services/geocodingService';
import { DestinationData } from '../context/AppContext';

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
}: DestinationSheetProps): React.ReactElement | null {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<GeocodingResult[]>([]);
  const [searching, setSearching] = useState(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchRequestRef = useRef(0);

  useEffect(() => {
    if (!isOpen) {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      searchRequestRef.current += 1;
      setQuery('');
      setResults([]);
      setSearching(false);
    }
  }, [isOpen]);

  useEffect(() => {
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      searchRequestRef.current += 1;
    };
  }, []);

  const handleQueryChange = useCallback((text: string) => {
    setQuery(text);
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }

    const trimmed = text.trim();
    if (trimmed.length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }

    const requestId = ++searchRequestRef.current;
    debounceRef.current = setTimeout(async () => {
      setSearching(true);
      try {
        const places = await searchPlaces(trimmed);
        if (requestId !== searchRequestRef.current) return;
        setResults(places);
      } finally {
        if (requestId === searchRequestRef.current) {
          setSearching(false);
        }
      }
    }, 300);
  }, []);

  const handleSelect = useCallback(
    (place: GeocodingResult) => {
      setQuery('');
      setResults([]);
      setSearching(false);
      onSelect({ name: place.name, lat: place.lat, lng: place.lng });
    },
    [onSelect]
  );

  const handleClear = useCallback(() => {
    setQuery('');
    setResults([]);
    setSearching(false);
    onClear();
  }, [onClear]);

  if (!isOpen) return null;

  return (
    <Modal
      transparent
      visible
      animationType="slide"
      onRequestClose={onClose}
    >
      <SafeAreaView style={styles.modalRoot}>
        <Pressable style={styles.backdrop} onPress={onClose} />
        <View style={styles.sheet}>
          <View style={styles.handle} />
          <Text style={styles.title}>Change Destination</Text>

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

          {results.length > 0 ? (
            <FlatList
              data={results}
              keyExtractor={(item) => `${item.lat}-${item.lng}`}
              keyboardShouldPersistTaps="handled"
              removeClippedSubviews
              maxToRenderPerBatch={5}
              renderItem={({ item }) => (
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
              )}
              contentContainerStyle={styles.listContent}
            />
          ) : (
            <View style={styles.footer}>
              <TouchableOpacity onPress={handleClear} style={styles.clearBtn}>
                <Text style={styles.clearText}>🗑 Remove destination</Text>
              </TouchableOpacity>
            </View>
          )}
        </View>
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  modalRoot: {
    flex: 1,
    justifyContent: 'flex-end',
  },
  backdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  sheet: {
    maxHeight: '88%',
    backgroundColor: Colors.background,
    borderTopLeftRadius: BorderRadius.xl,
    borderTopRightRadius: BorderRadius.xl,
    paddingHorizontal: Spacing.xl,
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.xl,
  },
  handle: {
    alignSelf: 'center',
    width: 44,
    height: 4,
    borderRadius: 2,
    backgroundColor: Colors.outlineVariant,
    marginBottom: Spacing.lg,
  },
  title: { ...Typography.titleLg, color: Colors.onSurface, marginBottom: Spacing.md },
  searchBox: { position: 'relative', marginBottom: Spacing.md },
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
    paddingTop: Spacing.md,
  },
  clearBtn: {
    alignItems: 'center',
    paddingVertical: Spacing.md,
  },
  clearText: { ...Typography.labelLg, color: Colors.error },
});
