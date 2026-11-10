import React, { useState, useRef, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  FlatList,
  TouchableOpacity,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import {
  useAppState,
  useAppDispatch,
  useChannel,
  broadcastMusicInvite,
  Song,
} from '../context/AppContext';
import { authFetch } from '../services/supabaseClient';
import * as audioService from '../services/audioPlayerService';
import SongRow, { SONG_ROW_HEIGHT } from '../components/SongRow';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'MusicSearch'>;
};

// In-memory query cache for instant search results
const searchCache = new Map<string, Song[]>();
const MAX_SEARCH_CACHE = 100;

export default function MusicSearchScreen({ navigation }: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const appState = useAppState();
  const dispatch = useAppDispatch();
  const channel = useChannel();

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Song[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const audioUrlCache = useRef<Record<string, string>>({});
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const searchRequestIdRef = useRef(0);
  const selectionGenRef = useRef(0);

  const performSearch = useCallback(async (text: string, expectedReqId?: number) => {
    const trimmed = text.trim();
    if (trimmed.length < 2) return;

    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }

    const reqId = expectedReqId ?? ++searchRequestIdRef.current;
    const lower = trimmed.toLowerCase();
    if (searchCache.has(lower)) {
      if (reqId === searchRequestIdRef.current) {
        setResults(searchCache.get(lower)!);
        setLoading(false);
        setError(null);
      }
      return;
    }

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    abortControllerRef.current = new AbortController();
    const signal = abortControllerRef.current.signal;

    setLoading(true);
    setError(null);
    try {
      const response = await authFetch(
        `/api/music/search?q=${encodeURIComponent(trimmed)}`,
        { signal }
      );
      if (reqId !== searchRequestIdRef.current) return;
      if (!response.ok) throw new Error('Search failed');
      const data: Song[] = await response.json();
      if (reqId !== searchRequestIdRef.current) return;

      if (searchCache.size >= MAX_SEARCH_CACHE) {
        const firstKey = searchCache.keys().next().value;
        if (firstKey) searchCache.delete(firstKey);
      }
      searchCache.set(lower, data);

      setResults(data);
    } catch (err) {
      if (reqId === searchRequestIdRef.current && (err as Error).name !== 'AbortError') {
        setError('Search failed — tap to retry');
        setResults([]);
      }
    } finally {
      if (reqId === searchRequestIdRef.current) {
        setLoading(false);
      }
    }
  }, []);

  const handleQueryChange = useCallback(
    (text: string) => {
      setQuery(text);
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }

      const trimmed = text.trim();
      if (trimmed.length < 2) {
        searchRequestIdRef.current++;
        setResults([]);
        setError(null);
        setLoading(false);
        return;
      }

      const lower = trimmed.toLowerCase();
      if (searchCache.has(lower)) {
        searchRequestIdRef.current++;
        setResults(searchCache.get(lower)!);
        setLoading(false);
        setError(null);
        return;
      }

      // Enter loading state immediately so "No songs found" is never flashed while typing
      setLoading(true);
      setError(null);
      const reqId = ++searchRequestIdRef.current;

      // 150ms responsive debounce
      debounceRef.current = setTimeout(() => performSearch(text, reqId), 150);
    },
    [performSearch]
  );

  const handleSelectSong = useCallback(
    async (song: Song) => {
      const gen = ++selectionGenRef.current;
      try {
        let audioUrl = audioUrlCache.current[song.id] ?? song.audioUrl;

        if (!audioUrl) {
          const response = await authFetch(
            `/api/music/play/${encodeURIComponent(song.id)}`
          );
          if (gen !== selectionGenRef.current) return;

          if (!response.ok) {
            const err = (await response.json()) as { error?: string };
            if (response.status === 504) {
              setError('Audio extraction timed out. Try another song.');
            } else {
              setError(err.error ?? "Couldn't load song — try another");
            }
            return;
          }
          const data = (await response.json()) as { audioUrl: string };
          if (!data.audioUrl) {
            setError("Couldn't load song — try another");
            return;
          }
          audioUrl = data.audioUrl;
          audioUrlCache.current[song.id] = audioUrl;
        }

        if (gen !== selectionGenRef.current) return;

        // Play locally with verified readiness
        const played = await audioService.playAudio(song.id, audioUrl, (status) => {
          if (!status.isLoaded) return;
          if (gen !== selectionGenRef.current) return;
          dispatch({
            type: 'UPDATE_POSITION',
            payload: {
              positionMs: status.positionMillis,
              durationMs: status.durationMillis ?? 0,
            },
          });
          if (status.didJustFinish) {
            dispatch({ type: 'SET_PLAYING', payload: false });
          }
        });

        if (gen !== selectionGenRef.current) return;

        if (!played) {
          setError("Couldn't start playback for this song. Try another.");
          dispatch({ type: 'SET_PLAYBACK_STATE', payload: 'error' });
          dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
          return;
        }

        const songWithUrl: Song = { ...song, audioUrl };
        const eventId = `music-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
        dispatch({ type: 'SET_CURRENT_SONG', payload: songWithUrl });
        dispatch({ type: 'SET_PLAYING', payload: true });
        dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
        dispatch({ type: 'SET_SYNC_STATUS', payload: 'syncing' });

        // Broadcast to partner using the handshake protocol with confirmed stream URL
        if (channel && appState.user) {
          dispatch({ type: 'SET_TICK_AUTHORITY', payload: appState.user.id });
          broadcastMusicInvite(
            channel,
            songWithUrl,
            0,
            appState.user.displayName || 'Driver',
            appState.user.id,
            eventId
          );
        }

        navigation.goBack();
      } catch {
        if (gen === selectionGenRef.current) {
          setError("Couldn't load song — try another");
        }
      }
    },
    [channel, appState.user, dispatch, navigation]
  );

  const renderSong = useCallback(
    ({ item }: { item: Song }) => (
      <SongRow
        song={item}
        isPlaying={appState.music.currentSong?.id === item.id}
        onPress={handleSelectSong}
      />
    ),
    [appState.music.currentSong?.id, handleSelectSong]
  );

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: colors.background }]}
      edges={['top', 'bottom']}
    >
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        {/* ── Header ─────────────────────────────────────── */}
        <View
          style={[
            styles.header,
            {
              backgroundColor: isDark
                ? colors.surfaceContainerLow
                : colors.surfaceContainerLowest,
              borderBottomColor: colors.divider,
            },
          ]}
        >
          <TextInput
            style={[
              styles.searchInput,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainer
                  : colors.surfaceContainerLow,
                color: colors.onSurface,
              },
            ]}
            placeholder="Search music…"
            placeholderTextColor={colors.outline}
            value={query}
            onChangeText={handleQueryChange}
            autoFocus
            returnKeyType="search"
            onSubmitEditing={() => performSearch(query)}
            accessibilityLabel="Search for music"
          />
          <TouchableOpacity
            onPress={() => navigation.goBack()}
            style={[
              styles.closeButton,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainerHigh
                  : colors.surfaceContainer,
              },
            ]}
          >
            <Text style={[styles.closeText, { color: colors.onSurfaceVariant }]}>
              ✕
            </Text>
          </TouchableOpacity>
        </View>

        {/* ── States ──────────────────────────────────────── */}
        {loading && (
          <View style={styles.centered}>
            <ActivityIndicator color={colors.primary} size="large" />
            <Text style={[styles.searchingText, { color: colors.onSurfaceVariant }]}>
              Searching tracks for &quot;{query}&quot;…
            </Text>
          </View>
        )}

        {!loading && error && (
          <TouchableOpacity
            style={styles.centered}
            onPress={() => performSearch(query)}
          >
            <Text style={[styles.errorText, { color: colors.error }]}>
              {error}
            </Text>
            <Text style={[styles.retryText, { color: colors.primary }]}>
              Tap to retry
            </Text>
          </TouchableOpacity>
        )}

        {!loading &&
          !error &&
          results.length === 0 &&
          query.trim().length >= 2 && (
            <View style={styles.centered}>
              <Text
                style={[styles.emptyText, { color: colors.onSurfaceVariant }]}
              >
                No songs found for &quot;{query}&quot;
              </Text>
            </View>
          )}

        {!loading && results.length > 0 && (
          <FlatList
            data={results}
            keyExtractor={(item) => item.id}
            renderItem={renderSong}
            contentContainerStyle={styles.listContent}
            keyboardShouldPersistTaps="handled"
            removeClippedSubviews
            maxToRenderPerBatch={10}
            windowSize={5}
            getItemLayout={(_data, index) => ({
              length: SONG_ROW_HEIGHT,
              offset: SONG_ROW_HEIGHT * index,
              index,
            })}
          />
        )}
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { flex: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    gap: Spacing.sm,
    borderBottomWidth: 1,
  },
  searchInput: {
    flex: 1,
    ...Typography.bodyLg,
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.md,
    borderRadius: BorderRadius.md,
  },
  closeButton: {
    padding: Spacing.sm,
    borderRadius: BorderRadius.full,
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  closeText: { ...Typography.titleMd, fontSize: 14 },
  centered: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  errorText: { ...Typography.bodyMd, textAlign: 'center' },
  retryText: { ...Typography.labelMd },
  emptyText: { ...Typography.bodyMd },
  searchingText: {
    ...Typography.bodyMd,
    fontWeight: '500',
    marginTop: Spacing.xs,
  },
  listContent: { paddingBottom: Spacing.xxl },
});
