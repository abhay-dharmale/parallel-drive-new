import React, { useState, useRef, useCallback, useEffect, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  FlatList,
  ActivityIndicator,
  Switch,
  Platform,
} from 'react-native';
import { Image, ImageStyle } from 'expo-image';
import Slider from '@react-native-community/slider';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import {
  useAppState,
  useAppDispatch,
  useChannel,
  broadcastMusicInvite,
  broadcastMusicResume,
  broadcastMusicPause,
  broadcastMusicSeek,
  ALWAYS_ALLOW_MUSIC_KEY,
  Song,
} from '../context/AppContext';
import { authFetch } from '../services/supabaseClient';
import * as audioService from '../services/audioPlayerService';
import SongRow, { SONG_ROW_HEIGHT } from './SongRow';
import { formatDuration } from '../utils/proximity';
import BrandLogo from './BrandLogo';
import YouTubePlayerHost from './YouTubePlayerHost';

// In-memory query cache for instant search results
const searchCache = new Map<string, Song[]>();
const MAX_SEARCH_CACHE = 100;

export default function MusicTab(): React.ReactElement {
  const { colors, isDark } = useTheme();
  const appState = useAppState();
  const dispatch = useAppDispatch();
  const channel = useChannel();

  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Song[]>([]);
  const [searching, setSearching] = useState(false);
  const [loadingAudioId, setLoadingAudioId] = useState<string | null>(null);
  const [seekDragging, setSeekDragging] = useState(false);
  const [seekValue, setSeekValue] = useState(0);

  const { music, partner, user, alwaysAllowMusic, session } = appState;
  const { currentSong, isPlaying, positionMs, durationMs, syncStatus, activeEventId, tickAuthorityUserId, eventSeq } = music;

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const searchRequestIdRef = useRef(0);
  const audioUrlCache = useRef<Record<string, string>>({});
  const selectionGenerationRef = useRef(0);
  // Separate track identity from control-request generations so pause/resume does not stop progress updates.
  const trackStatusGenerationRef = useRef(0);

  // ── Always Allow Toggle ───────────────────────────────────────
  const handleToggleAlwaysAllow = useCallback(
    (value: boolean) => {
      dispatch({ type: 'SET_ALWAYS_ALLOW_MUSIC', payload: value });
      AsyncStorage.setItem(ALWAYS_ALLOW_MUSIC_KEY, value ? 'true' : 'false').catch(
        () => {}
      );
    },
    [dispatch]
  );

  // ── Search Handler ────────────────────────────────────────────
  const performSearch = useCallback(async (text: string, expectedReqId?: number) => {
    const trimmed = text.trim();
    if (trimmed.length < 2) {
      setResults([]);
      setSearching(false);
      return;
    }

    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }

    const reqId = expectedReqId ?? ++searchRequestIdRef.current;
    const lower = trimmed.toLowerCase();

    if (searchCache.has(lower)) {
      if (reqId === searchRequestIdRef.current) {
        setResults(searchCache.get(lower)!);
        setSearching(false);
      }
      return;
    }

    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    abortControllerRef.current = new AbortController();
    const signal = abortControllerRef.current.signal;

    setSearching(true);
    try {
      const res = await authFetch(
        `/api/music/search?q=${encodeURIComponent(trimmed)}`,
        { signal }
      );
      if (reqId !== searchRequestIdRef.current) return;
      if (!res.ok) throw new Error('Search failed');
      const data: Song[] = await res.json();
      if (reqId !== searchRequestIdRef.current) return;

      if (searchCache.size >= MAX_SEARCH_CACHE) {
        const firstKey = searchCache.keys().next().value;
        if (firstKey) searchCache.delete(firstKey);
      }
      searchCache.set(lower, data);

      setResults(data);
    } catch (err) {
      if (reqId === searchRequestIdRef.current && (err as Error).name !== 'AbortError') {
        console.warn('[music-search] search error:', err);
      }
    } finally {
      // Only release the searching state if this is the authoritative active request
      if (reqId === searchRequestIdRef.current) {
        setSearching(false);
      }
    }
  }, []);

  const handleQueryChange = useCallback(
    (text: string) => {
      setQuery(text);
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }

      const trimmed = text.trim();
      if (trimmed.length < 2) {
        searchRequestIdRef.current++;
        setResults([]);
        setSearching(false);
        return;
      }

      const lower = trimmed.toLowerCase();
      if (searchCache.has(lower)) {
        searchRequestIdRef.current++;
        setResults(searchCache.get(lower)!);
        setSearching(false);
        return;
      }

      // Enter searching state immediately so "no tracks found" is never flashed while typing
      setSearching(true);
      const reqId = ++searchRequestIdRef.current;

      // 150ms responsive debounce
      debounceTimerRef.current = setTimeout(() => {
        performSearch(text, reqId);
      }, 150);
    },
    [performSearch]
  );

  const handleClearQuery = useCallback(() => {
    searchRequestIdRef.current++;
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    setQuery('');
    setResults([]);
    setSearching(false);
  }, []);

  // ── Select and Play Song ──────────────────────────────────────
  const handleSelectSong = useCallback(
    async (song: Song) => {
      const gen = ++selectionGenerationRef.current;
      setLoadingAudioId(song.id);
      try {
        let audioUrl = audioUrlCache.current[song.id] ?? song.audioUrl;

        if (!audioUrl) {
          const res = await authFetch(
            `/api/music/play/${encodeURIComponent(song.id)}`
          );
          if (!res.ok) throw new Error('Audio extraction failed');
          const data = (await res.json()) as { audioUrl: string };
          audioUrl = data.audioUrl;
          audioUrlCache.current[song.id] = audioUrl;
        }

        // Drop if a newer song selection arrived while fetching URL
        if (gen !== selectionGenerationRef.current) {
          return;
        }

        const songWithUrl: Song = { ...song, audioUrl };
        const eventId = `music-inv-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
        const nextSeq = (eventSeq || 0) + 1;
        // Invalidate the previous native status callback only once the new selection is valid.
        const trackGen = ++trackStatusGenerationRef.current;

        dispatch({ type: 'SET_CURRENT_SONG', payload: songWithUrl });
        dispatch({ type: 'SET_TICK_AUTHORITY', payload: user?.id ?? null });
        dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
        dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });
        dispatch({ type: 'SET_SYNC_STATUS', payload: 'syncing' });

        // Play locally with verified readiness
        const played = await audioService.playAudio(song.id, audioUrl, (status) => {
          if (!status.isLoaded) return;
          // selectionGenerationRef also changes on pause/resume; that must not kill
          // the native status listener for the current track.
          if (trackGen !== trackStatusGenerationRef.current) return;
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

        if (gen !== selectionGenerationRef.current) {
          return;
        }

        if (played) {
          dispatch({ type: 'SET_PLAYING', payload: true });

          // Broadcast music_invite handshake to partner only after local start succeeds
          if (channel && user) {
            broadcastMusicInvite(
              channel,
              songWithUrl,
              0,
              user.displayName || 'Driver',
              user.id,
              eventId,
              nextSeq
            );
          }
        } else {
          console.warn('[music] local playback preparation failed for song:', song.id);
          dispatch({ type: 'SET_PLAYBACK_STATE', payload: 'error' });
          dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
        }
      } catch (err) {
        console.warn('[music] track play error:', err);
      } finally {
        if (gen === selectionGenerationRef.current) {
          setLoadingAudioId(null);
        }
      }
    },
    [channel, user, eventSeq, dispatch]
  );

  // ── Play / Pause ──────────────────────────────────────────────
  const handlePlayPause = useCallback(async () => {
    if (!currentSong) return;
    const gen = ++selectionGenerationRef.current;
    try {
      if (isPlaying) {
        await audioService.pauseAudio();
        if (gen !== selectionGenerationRef.current) return;
        dispatch({ type: 'SET_PLAYING', payload: false });
        const pos = await audioService.getPosition();
        const nextSeq = (eventSeq || 0) + 1;
        dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });
        if (channel && user) {
          broadcastMusicPause(
            channel,
            pos,
            user.displayName || 'Driver',
            currentSong.id,
            tickAuthorityUserId ?? user.id,
            user.id,
            activeEventId || undefined,
            nextSeq,
            session?.id
          );
        }
      } else {
        // Verify native player track matches the UI currentSong before resuming
        const activeTrack = audioService.getActiveTrack();
        if (
          !activeTrack ||
          activeTrack.songId !== currentSong.id ||
          activeTrack.status === 'error'
        ) {
          console.warn(
            '[music] Native player track does not match expected song. Reloading:',
            currentSong.id,
            activeTrack?.songId
          );
          await handleSelectSong(currentSong);
          return;
        }

        const resumed = await audioService.resumeAudio();
        if (gen !== selectionGenerationRef.current) return;

        if (!resumed) {
          console.warn('[music] resumeAudio failed. Reloading expected track:', currentSong.id);
          await handleSelectSong(currentSong);
          return;
        }

        const nextSeq = (eventSeq || 0) + 1;
        dispatch({ type: 'SET_PLAYING', payload: true });
        dispatch({ type: 'SET_TICK_AUTHORITY', payload: tickAuthorityUserId || (user?.id ?? null) });
        dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });
        const pos = await audioService.getPosition();
        if (channel && user) {
          const eventId = `music-res-${Date.now()}`;
          dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
          dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
          broadcastMusicResume(
            channel,
            pos,
            user.displayName || 'Driver',
            currentSong.id,
            tickAuthorityUserId || user.id,
            user.id,
            eventId,
            nextSeq,
            session?.id
          );
        }
      }
    } catch (err) {
      console.warn('[music] toggle play/pause error:', err);
    }
  }, [currentSong, isPlaying, channel, user, activeEventId, tickAuthorityUserId, eventSeq, session?.id, dispatch, handleSelectSong]);

  // ── Seek ───────────────────────────────────────────────────────
  const handleSeekComplete = useCallback(
    async (value: number) => {
      setSeekDragging(false);
      const ms = Math.round(value);
      if (!isFinite(ms) || ms < 0 || !currentSong) return;

      const activeTrack = audioService.getActiveTrack();
      if (!activeTrack || activeTrack.songId !== currentSong.id || activeTrack.status === 'error') {
        console.warn('[music] Cannot seek: native track does not match current song');
        return;
      }

      await audioService.seekAudio(ms);
      const nextSeq = (eventSeq || 0) + 1;
      dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: ms } });
      dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });
      if (channel && user) {
        broadcastMusicSeek(
          channel,
          ms,
          currentSong.id,
          tickAuthorityUserId ?? user.id,
          user.id,
          activeEventId || undefined,
          nextSeq,
          session?.id
        );
      }
    },
    [channel, currentSong, user, activeEventId, tickAuthorityUserId, eventSeq, session?.id, dispatch]
  );

  const progressMs = seekDragging ? seekValue : positionMs;

  return (
    <View style={styles.container}>
      {/* ── Header: Title & Settings ─────────────────────────── */}
      <View
        style={[
          styles.headerCard,
          {
            backgroundColor: isDark
              ? colors.surfaceContainerLow
              : colors.surfaceContainerLowest,
            borderColor: colors.divider,
          },
        ]}
      >
        <View style={styles.headerTop}>
          <View>
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              <BrandLogo size={22} showWordmark={false} animated={false} style={{ marginRight: 6 }} />
              <Text style={[styles.headerTitle, { color: colors.onSurface }]}>
                Music
              </Text>
            </View>
            <Text style={[styles.headerSubtitle, { color: syncStatus === 'error' ? colors.error : colors.onSurfaceVariant }]}>
              {partner?.isConnected
                ? syncStatus === 'synced'
                  ? `Synced with ${partner.displayName}`
                  : syncStatus === 'syncing'
                  ? `Syncing with ${partner.displayName}...`
                  : syncStatus === 'error'
                  ? 'Could not sync — tap song to retry'
                  : `Playing alongside ${partner.displayName}`
                : 'Free high-fidelity audio stream'}
            </Text>
          </View>

          <View style={styles.switchContainer}>
            <Text style={[styles.switchLabel, { color: colors.onSurfaceVariant }]}>
              Always Allow
            </Text>
            <Switch
              value={alwaysAllowMusic}
              onValueChange={handleToggleAlwaysAllow}
              trackColor={{ false: colors.outlineVariant, true: colors.primary }}
              thumbColor="#FFFFFF"
            />
          </View>
        </View>
      </View>

      {/* ── Now Playing Card (if song selected) ─────────────── */}
      {currentSong && (
        <View
          style={[
            styles.playerCard,
            {
              backgroundColor: isDark
                ? colors.surfaceContainerLow
                : colors.surfaceContainerLowest,
              borderColor: colors.divider,
            },
          ]}
        >
          <View style={styles.playerTop}>
            {currentSong.thumbnail ? (
              <Image
                source={{ uri: currentSong.thumbnail }}
                style={styles.playerArt as ImageStyle}
                contentFit="cover"
                cachePolicy="memory-disk"
              />
            ) : (
              <View
                style={[
                  styles.playerArtPlaceholder,
                  {
                    backgroundColor: isDark
                      ? colors.surfaceContainer
                      : colors.surfaceContainerHigh,
                  },
                ]}
              >
                <Text style={styles.artNote}>♪</Text>
              </View>
            )}

            <View style={styles.playerMeta}>
              <Text
                style={[styles.playerSongTitle, { color: colors.onSurface }]}
                numberOfLines={1}
              >
                {currentSong.title}
              </Text>
              <Text
                style={[styles.playerArtist, { color: colors.onSurfaceVariant }]}
                numberOfLines={1}
              >
                {currentSong.artist}
              </Text>
            </View>

            <TouchableOpacity
              onPress={handlePlayPause}
              style={[styles.playBtn, { backgroundColor: colors.primary }]}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel={isPlaying ? 'Pause music' : 'Play music'}
            >
              <Text style={[styles.playIcon, { color: colors.onPrimary }]}>
                {isPlaying ? '❚❚' : '▶'}
              </Text>
            </TouchableOpacity>
          </View>

          {/* Scrub Slider */}
          <View style={styles.sliderContainer}>
            <Slider
              style={styles.slider}
              minimumValue={0}
              maximumValue={durationMs > 0 ? durationMs : 1}
              value={Math.min(progressMs, durationMs > 0 ? durationMs : 0)}
              minimumTrackTintColor={colors.primary}
              maximumTrackTintColor={
                isDark ? colors.surfaceContainerHigh : colors.surfaceContainer
              }
              thumbTintColor={colors.primary}
              disabled={durationMs === 0}
              onSlidingStart={(val) => {
                setSeekDragging(true);
                setSeekValue(val);
              }}
              onValueChange={setSeekValue}
              onSlidingComplete={handleSeekComplete}
              accessibilityLabel="Music position slider"
            />
            <View style={styles.timeRow}>
              <Text style={[styles.timeText, { color: colors.onSurfaceVariant }]}>
                {formatDuration(Math.floor(progressMs / 1000))}
              </Text>
              <Text style={[styles.timeText, { color: colors.onSurfaceVariant }]}>
                {formatDuration(Math.floor(durationMs / 1000))}
              </Text>
            </View>
          </View>

          {/* Official Embedded YouTube Player Host */}
          <YouTubePlayerHost />
        </View>
      )}

      {/* ── Search Input ─────────────────────────────────────── */}
      <View
        style={[
          styles.searchBox,
          {
            backgroundColor: isDark
              ? colors.surfaceContainerLow
              : colors.surfaceContainerLowest,
            borderColor: colors.divider,
          },
        ]}
      >
        <Text style={[styles.searchIcon, { color: colors.outline }]}>⚲</Text>
        <TextInput
          style={[styles.searchInput, { color: colors.onSurface }]}
          placeholder="Search any song or artist..."
          placeholderTextColor={colors.outline}
          value={query}
          onChangeText={handleQueryChange}
          returnKeyType="search"
          onSubmitEditing={() => performSearch(query)}
          accessibilityLabel="Search songs"
        />
        {searching ? (
          <ActivityIndicator size="small" color={colors.primary} />
        ) : query.length > 0 ? (
          <TouchableOpacity
            onPress={handleClearQuery}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityRole="button"
            accessibilityLabel="Clear search input"
          >
            <Text style={[styles.clearQueryIcon, { color: colors.outline }]}>✕</Text>
          </TouchableOpacity>
        ) : null}
      </View>

      {/* ── Search Results List ──────────────────────────────── */}
      {searching ? (
        <View style={styles.searchingContainer}>
          <ActivityIndicator size="large" color={colors.primary} />
          <Text style={[styles.searchingText, { color: colors.onSurfaceVariant }]}>
            Searching tracks for &quot;{query}&quot;…
          </Text>
        </View>
      ) : results.length > 0 ? (
        <FlatList
          data={results}
          keyExtractor={(item) => item.id}
          keyboardShouldPersistTaps="handled"
          removeClippedSubviews
          maxToRenderPerBatch={8}
          windowSize={5}
          getItemLayout={(_data, index) => ({
            length: SONG_ROW_HEIGHT,
            offset: SONG_ROW_HEIGHT * index,
            index,
          })}
          renderItem={({ item }) => (
            <View style={styles.rowWrapper}>
              <SongRow
                song={item}
                isPlaying={currentSong?.id === item.id && isPlaying}
                onPress={handleSelectSong}
              />
              {loadingAudioId === item.id && (
                <View style={styles.loadingRowOverlay}>
                  <ActivityIndicator color={colors.primary} size="small" />
                </View>
              )}
            </View>
          )}
          style={[
            styles.list,
            {
              backgroundColor: isDark
                ? colors.surfaceContainerLow
                : colors.surfaceContainerLowest,
              borderColor: colors.divider,
            },
          ]}
        />
      ) : query.trim().length >= 2 ? (
        <View style={styles.emptyContainer}>
          <Text style={[styles.emptyText, { color: colors.onSurfaceVariant }]}>
            No tracks found for &quot;{query}&quot;
          </Text>
        </View>
      ) : (
        <View style={styles.emptyPrompt}>
          <Text style={[styles.emptyPromptTitle, { color: colors.onSurface }]}>
            Soundtrack your drive
          </Text>
          <Text
            style={[styles.emptyPromptSub, { color: colors.onSurfaceVariant }]}
          >
            Search millions of free tracks. Both cars hear the exact same beat.
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.sm,
    gap: Spacing.md,
  },
  headerCard: {
    borderRadius: BorderRadius.xl,
    paddingHorizontal: Spacing.xl,
    paddingVertical: Spacing.md + 2,
    borderWidth: 1,
    ...Shadows.card,
  },
  headerTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  headerTitle: {
    ...Typography.titleLg,
    fontWeight: '800',
    fontSize: 20,
  },
  headerSubtitle: {
    ...Typography.bodySm,
    marginTop: 2,
  },
  switchContainer: {
    alignItems: 'center',
    gap: 2,
  },
  switchLabel: {
    fontSize: 10,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  playerCard: {
    borderRadius: BorderRadius.xl,
    padding: Spacing.lg,
    borderWidth: 1,
    ...Shadows.card,
  },
  playerTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
  },
  playerArt: {
    width: 52,
    height: 52,
    borderRadius: BorderRadius.md,
  },
  playerArtPlaceholder: {
    width: 52,
    height: 52,
    borderRadius: BorderRadius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  artNote: {
    fontSize: 20,
  },
  playerMeta: {
    flex: 1,
  },
  playerSongTitle: {
    ...Typography.titleMd,
    fontSize: 16,
    fontWeight: '700',
  },
  playerArtist: {
    ...Typography.bodySm,
    marginTop: 2,
  },
  playBtn: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playIcon: {
    fontSize: 18,
    fontWeight: '700',
  },
  sliderContainer: {
    marginTop: Spacing.sm,
  },
  slider: {
    width: '100%',
    height: 36,
  },
  timeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: -8,
  },
  timeText: {
    fontSize: 11,
    fontWeight: '500',
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: BorderRadius.lg,
    paddingHorizontal: Spacing.md,
    paddingVertical: Platform.OS === 'ios' ? Spacing.sm + 2 : Spacing.xs,
    borderWidth: 1,
    gap: Spacing.sm,
  },
  searchIcon: {
    fontSize: 16,
  },
  searchInput: {
    flex: 1,
    ...Typography.bodyMd,
    fontSize: 15,
  },
  clearQueryIcon: {
    fontSize: 14,
    fontWeight: '700',
    padding: Spacing.xs,
  },
  list: {
    flex: 1,
    borderRadius: BorderRadius.xl,
    borderWidth: 1,
    overflow: 'hidden',
  },
  rowWrapper: {
    position: 'relative',
  },
  loadingRowOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.2)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyContainer: {
    paddingVertical: Spacing.xxl,
    alignItems: 'center',
  },
  searchingContainer: {
    paddingVertical: Spacing.xxl + 8,
    alignItems: 'center',
    justifyContent: 'center',
    gap: Spacing.md,
  },
  searchingText: {
    ...Typography.bodyMd,
    fontWeight: '500',
  },
  emptyText: {
    ...Typography.bodyMd,
  },
  emptyPrompt: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: Spacing.xxl,
  },
  emptyPromptTitle: {
    ...Typography.titleLg,
    fontWeight: '700',
    marginBottom: Spacing.xs,
  },
  emptyPromptSub: {
    ...Typography.bodySm,
    textAlign: 'center',
    lineHeight: 18,
  },
});
