import React, { useState, useRef, useCallback, useEffect } from 'react';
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
import { useTapGuard } from '../hooks/useTapGuard';
import { newEventId } from '../utils/eventId';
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
import ProPaywallModal from '../components/ProPaywallModal';
import { hasProAccess, subscribeProChanges } from '../services/purchaseService';
import {
  fetchAudiusTrending,
  fetchYouTubeTrending,
  fetchSpotifyTopTracks,
  musicBackendGet,
  searchAudiusDirect,
} from '../services/music/defaultTracks';
import {
  MusicServiceError,
  fetchWithTimeoutRetry,
  musicErrorMessage,
} from '../services/music/musicNet';
import AppIcon from '../components/AppIcon';
import {
  isSpotifyConnected,
  connectSpotify,
  getValidSpotifyAccessToken,
} from '../services/music/spotifyAuthService';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'MusicSearch'>;
};

type MusicSource = 'audius' | 'spotify' | 'youtube';

// In-memory query cache for instant search results partitioned by source
const searchCache = new Map<string, { data: Song[]; atMs: number }>();
const MAX_SEARCH_CACHE = 120;
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;

function cleanHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

export default function MusicSearchScreen({ navigation }: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const appState = useAppState();
  const dispatch = useAppDispatch();
  const channel = useChannel();

  const [selectedSource, setSelectedSource] = useState<MusicSource>('audius');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Song[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [isPro, setIsPro] = useState(false);
  const [paywallOpen, setPaywallOpen] = useState(false);
  const [spotifyLinked, setSpotifyLinked] = useState(false);
  const [connectingSpotify, setConnectingSpotify] = useState(false);

  const audioUrlCache = useRef<Record<string, string>>({});
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const searchRequestIdRef = useRef(0);
  const selectionGenRef = useRef(0);
  const pendingSourceTabRef = useRef<MusicSource | null>(null);

  // Check Pro and Spotify statuses on mount
  useEffect(() => {
    let active = true;
    hasProAccess().then((ok) => { if (active) setIsPro(ok); });
    const unsubPro = subscribeProChanges(() => {
      hasProAccess().then((ok) => { if (active) setIsPro(ok); });
    });
    isSpotifyConnected().then((linked) => { if (active) setSpotifyLinked(linked); });
    return () => {
      active = false;
      unsubPro();
    };
  }, []);

  // Default per-source charts when not searching (parity with MusicTab —
  // this screen previously showed a blank list until the user searched).
  const defaultGenRef = useRef(0);
  useEffect(() => {
    if (query.trim().length >= 2 || results.length > 0) return;
    const gen = ++defaultGenRef.current;
    const source = selectedSource;
    setLoading(true);
    (async () => {
      try {
        let songs: Song[] | null = [];
        if (source === 'audius') songs = await fetchAudiusTrending();
        else if (source === 'youtube') songs = await fetchYouTubeTrending();
        else {
          const top = await fetchSpotifyTopTracks();
          songs = top.kind === 'ok' ? top.songs : [];
        }
        if (gen !== defaultGenRef.current) return;
        if (songs && songs.length > 0) setResults(songs.slice(0, 15));
      } catch (err) {
        if (gen === defaultGenRef.current) {
          setError(
            err instanceof MusicServiceError
              ? musicErrorMessage(err.code, 'Trending')
              : 'Could not load trending right now — tap search to retry.'
          );
        }
      } finally {
        if (gen === defaultGenRef.current) setLoading(false);
      }
    })();
  }, [selectedSource, query, results.length, spotifyLinked]);

  const handleSelectSourceTab = async (source: MusicSource) => {
    if (source === 'audius') {
      setSelectedSource('audius');
      setResults([]);
      setError(null);
      if (query.trim().length >= 2) performSearch(query, undefined, 'audius');
      return;
    }

    // Check Pro entitlement for Spotify and YouTube
    const proActive = await hasProAccess();
    setIsPro(proActive);
    if (!proActive) {
      pendingSourceTabRef.current = source;
      setPaywallOpen(true);
      return;
    }

    setSelectedSource(source);
    setResults([]);
    setError(null);

    if (source === 'spotify') {
      const connected = await isSpotifyConnected();
      setSpotifyLinked(connected);
      if (connected && query.trim().length >= 2) {
        performSearch(query, undefined, 'spotify');
      }
    } else if (source === 'youtube') {
      if (query.trim().length >= 2) {
        performSearch(query, undefined, 'youtube');
      }
    }
  };

  const handleConnectSpotify = async () => {
    setConnectingSpotify(true);
    setError(null);
    try {
      const res = await connectSpotify();
      if (res.success) {
        setSpotifyLinked(true);
        if (query.trim().length >= 2) {
          performSearch(query, undefined, 'spotify');
        }
      } else if (res.error) {
        setError(res.error);
      }
    } finally {
      setConnectingSpotify(false);
    }
  };

  const performSearch = useCallback(
    async (text: string, expectedReqId?: number, sourceOverride?: MusicSource) => {
      const source = sourceOverride || selectedSource;
      const trimmed = text.trim();
      if (trimmed.length < 2) return;

      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }

      const reqId = expectedReqId ?? ++searchRequestIdRef.current;
      const cacheKey = `${source}:${trimmed.toLowerCase()}`;

      const cachedEntry = searchCache.get(cacheKey);
      if (cachedEntry && cachedEntry.data.length > 0 && Date.now() - cachedEntry.atMs < SEARCH_CACHE_TTL_MS) {
        if (reqId === searchRequestIdRef.current) {
          setResults(cachedEntry.data);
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
        let songs: Song[] = [];

        if (source === 'spotify') {
          const token = await getValidSpotifyAccessToken();
          let spotifyTracks: Song[] = [];

          if (token) {
            try {
              const url = `https://api.spotify.com/v1/search?q=${encodeURIComponent(
                trimmed
              )}&type=track&limit=25&market=IN`;
              let res = await fetchWithTimeoutRetry(
                url,
                { headers: { Authorization: `Bearer ${token}` } },
                { timeoutMs: 6000, retries: 1, signal }
              );
              // 401 retry with a force-refreshed token — this screen
              // never got the retry MusicTab received, so a revoked-but-
              // unexpired token silently emptied every Spotify search
              // here and fell through to the fallback catalogs.
              if (res.status === 401) {
                const fresh = await getValidSpotifyAccessToken(true);
                if (fresh) {
                  res = await fetchWithTimeoutRetry(
                    url,
                    { headers: { Authorization: `Bearer ${fresh}` } },
                    { timeoutMs: 6000, retries: 1, signal }
                  );
                }
              }

              if (reqId !== searchRequestIdRef.current) return;
              if (res.ok) {
                const data = await res.json();
                spotifyTracks = (data.tracks?.items || []).map((item: any) => ({
                  id: item.id,
                  title: item.name,
                  artist: item.artists?.map((a: any) => a.name).join(', ') || 'Artist',
                  thumbnail: item.album?.images?.[0]?.url || '',
                  duration: Math.round((item.duration_ms || 0) / 1000),
                  source: 'spotify' as const,
                  uri: item.uri,
                }));
              }
            } catch (e) {
              console.warn('[Spotify search error]:', e);
            }
          }

          if (reqId !== searchRequestIdRef.current) return;

          if (spotifyTracks.length > 0) {
            songs = spotifyTracks;
          } else {
            // High-fidelity fallback: query YouTube backend catalog first for latest releases & movie soundtracks
            try {
              const ytEndpoint = `/api/music/search?q=${encodeURIComponent(trimmed)}&source=youtube`;
              const { data: ytData } = await musicBackendGet(ytEndpoint, {
                timeoutMs: 6000,
                signal,
              });
              if (reqId !== searchRequestIdRef.current) return;
              {
                if (Array.isArray(ytData) && ytData.length > 0) {
                  songs = ytData.map((item: any) => ({
                    id: item.id || item.youtubeVideoId,
                    youtubeVideoId: item.youtubeVideoId || item.id,
                    title: cleanHtmlEntities(item.title || 'Unknown Track'),
                    artist: cleanHtmlEntities(item.artist || 'Artist'),
                    thumbnail: item.thumbnail || '',
                    duration: item.duration || 0,
                    source: 'spotify' as const,
                  }));
                }
              }
            } catch {}

            // Additional regional music catalog fallback if YouTube had no results
            if (songs.length === 0) {
              try {
                const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(
                  trimmed
                )}&entity=song&limit=25&country=IN`;
                const itunesRes = await fetchWithTimeoutRetry(itunesUrl, {}, { timeoutMs: 6000, retries: 0, signal });
                if (reqId !== searchRequestIdRef.current) return;
                if (itunesRes.ok) {
                  const itunesData = await itunesRes.json();
                  if (Array.isArray(itunesData.results) && itunesData.results.length > 0) {
                    songs = itunesData.results.map((item: any) => ({
                      id: String(item.trackId || item.collectionId),
                      title: item.trackName || item.collectionName || 'Track',
                      artist: item.artistName || 'Artist',
                      thumbnail: (item.artworkUrl100 || '').replace('100x100bb', '600x600bb'),
                      duration: Math.round((item.trackTimeMillis || 180000) / 1000),
                      source: 'spotify' as const,
                    }));
                  }
                }
              } catch (itunesErr) {
                console.warn('[iTunes search fallback error]:', itunesErr);
              }
            }
          }
        } else if (source === 'youtube') {
          // Route through backend cached search service (server-side key + Redis cache)
          const endpoint = `/api/music/search?q=${encodeURIComponent(trimmed)}&source=youtube`;
          const { data } = await musicBackendGet(endpoint, { timeoutMs: 7000, signal });
          if (reqId !== searchRequestIdRef.current) return;
          songs = (Array.isArray(data) ? data : []).map((item: any) => ({
            id: item.id || item.youtubeVideoId,
            youtubeVideoId: item.youtubeVideoId || item.id,
            title: cleanHtmlEntities(item.title || 'Unknown Track'),
            artist: cleanHtmlEntities(item.artist || 'Artist'),
            thumbnail: item.thumbnail || '',
            duration: item.duration || 0,
            source: 'youtube' as const,
          }));
        } else {
          // Audius via backend proxy, with the same direct-Audius fallback
          // as MusicTab when the backend hop fails or returns nothing.
          const endpoint = `/api/music/search?q=${encodeURIComponent(trimmed)}&source=audius`;
          let backendSongs: Song[] = [];
          let backendFailed = false;
          try {
            const { data } = await musicBackendGet(endpoint, { timeoutMs: 7000, signal });
            if (reqId !== searchRequestIdRef.current) return;
            backendSongs = Array.isArray(data) ? data : [];
          } catch (backendErr) {
            if ((backendErr as Error).name === 'AbortError') throw backendErr;
            backendFailed = true;
          }
          if (reqId !== searchRequestIdRef.current) return;
          if (!backendFailed && Array.isArray(backendSongs) && backendSongs.length > 0) {
            songs = backendSongs;
          } else {
            songs = await searchAudiusDirect(trimmed);
          }
        }

        if (reqId !== searchRequestIdRef.current) return;

        if (songs.length > 0) {
          if (searchCache.size >= MAX_SEARCH_CACHE) {
            const firstKey = searchCache.keys().next().value;
            if (firstKey) searchCache.delete(firstKey);
          }
          searchCache.set(cacheKey, { data: songs, atMs: Date.now() });
        }

        setResults(songs);
      } catch (err) {
        if (reqId === searchRequestIdRef.current && (err as Error).name !== 'AbortError') {
          setError(
            err instanceof MusicServiceError
              ? musicErrorMessage(err.code, 'Search')
              : 'Search failed — tap to retry'
          );
          setResults([]);
        }
      } finally {
        if (reqId === searchRequestIdRef.current) {
          setLoading(false);
        }
      }
    },
    [selectedSource]
  );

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

      const cacheKey = `${selectedSource}:${trimmed.toLowerCase()}`;
      const cachedEntry = searchCache.get(cacheKey);
      if (cachedEntry && cachedEntry.data.length > 0 && Date.now() - cachedEntry.atMs < SEARCH_CACHE_TTL_MS) {
        searchRequestIdRef.current++;
        setResults(cachedEntry.data);
        setLoading(false);
        setError(null);
        return;
      }

      setLoading(true);
      setError(null);
      const reqId = ++searchRequestIdRef.current;

      // Responsive 180ms debounce
      debounceRef.current = setTimeout(() => performSearch(text, reqId), 180);
    },
    [performSearch, selectedSource]
  );

  const tapGuard = useTapGuard();
  const [selectingSongId, setSelectingSongId] = useState<string | null>(null);
  const selectSongInner = useCallback(
    async (song: Song) => {
      const gen = ++selectionGenRef.current;
      try {
        const source = song.source || selectedSource;
        const songWithSource: Song = { ...song, source };

        let played = false;

        if (source === 'spotify') {
          played = await audioService.playTrack(
            {
              id: song.id,
              source: 'spotify',
              title: song.title,
              artist: song.artist,
              thumbnail: song.thumbnail,
              duration: song.duration,
              uri: song.uri || `spotify:track:${song.id}`,
            },
            0,
            (status) => {
              if (gen !== selectionGenRef.current) return;
              dispatch({
                type: 'UPDATE_POSITION',
                payload: {
                  positionMs: status.positionMillis,
                  durationMs: Math.max(status.durationMillis ?? 0, (song.duration || 0) * 1000),
                },
              });
              if (status.didJustFinish) {
                dispatch({ type: 'SET_PLAYING', payload: false });
              }
            }
          );
        } else if (source === 'youtube') {
          played = await audioService.playTrack(
            {
              id: song.id,
              source: 'youtube',
              title: song.title,
              artist: song.artist,
              thumbnail: song.thumbnail,
              duration: song.duration,
              youtubeVideoId: song.youtubeVideoId || song.id,
            },
            0,
            (status) => {
              if (gen !== selectionGenRef.current) return;
              dispatch({
                type: 'UPDATE_POSITION',
                payload: {
                  positionMs: status.positionMillis,
                  durationMs: Math.max(status.durationMillis ?? 0, (song.duration || 0) * 1000),
                },
              });
              if (status.didJustFinish) {
                dispatch({ type: 'SET_PLAYING', payload: false });
              }
            }
          );
        } else {
          // Audius stream resolution
          let audioUrl = audioUrlCache.current[song.id] ?? song.audioUrl;
          if (!audioUrl) {
            const response = await authFetch(
              `/api/music/play/${encodeURIComponent(song.id)}`,
              { timeoutMs: 8000 }
            );
            if (gen !== selectionGenRef.current) return;
            if (!response.ok) {
              setError("Couldn't load song — try another");
              return;
            }
            const data = (await response.json()) as { audioUrl: string };
            audioUrl = data.audioUrl;
            audioUrlCache.current[song.id] = audioUrl;
          }

          songWithSource.audioUrl = audioUrl;

          played = await audioService.playAudio(song.id, audioUrl, (status) => {
            if (!status.isLoaded) return;
            if (gen !== selectionGenRef.current) return;
            dispatch({
              type: 'UPDATE_POSITION',
              payload: {
                positionMs: status.positionMillis,
                durationMs: Math.max(status.durationMillis ?? 0, (song.duration || 0) * 1000),
              },
            });
            if (status.didJustFinish) {
              dispatch({ type: 'SET_PLAYING', payload: false });
            }
          });
        }

        if (gen !== selectionGenRef.current) return;

        if (!played) {
          const playbackError = audioService.getLastPlaybackError();
          setError(
            playbackError
              ? `${playbackError.title} — ${playbackError.message}`
              : "Couldn't start playback for this song. Try another."
          );
          dispatch({ type: 'SET_PLAYBACK_STATE', payload: 'error' });
          dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
          return;
        }

        const eventId = newEventId('music');
        dispatch({ type: 'SET_CURRENT_SONG', payload: songWithSource });
        dispatch({ type: 'SET_PLAYING', payload: true });
        dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
        dispatch({ type: 'SET_SYNC_STATUS', payload: 'syncing' });

        // Broadcast to partner using the handshake protocol with confirmed stream URL
        if (channel && appState.user) {
          dispatch({ type: 'SET_TICK_AUTHORITY', payload: appState.user.id });
          broadcastMusicInvite(
            channel,
            songWithSource,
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
    [channel, appState.user, dispatch, navigation, selectedSource]
  );

  const handleSelectSong = useCallback(
    async (song: Song) => {
      // PR-4: same-song double-tap plays/broadcasts once.
      if (!tapGuard.tryAcquire(`song:${song.id}`)) return;
      setSelectingSongId(song.id);
      try {
        await selectSongInner(song);
      } finally {
        setSelectingSongId((cur) => (cur === song.id ? null : cur));
        tapGuard.release(`song:${song.id}`);
      }
    },
    [tapGuard, selectSongInner]
  );

  const renderSong = useCallback(
    ({ item }: { item: Song }) => (
      <SongRow
        song={item}
        isPlaying={appState.music.currentSong?.id === item.id}
        isLoading={selectingSongId === item.id}
        onPress={handleSelectSong}
      />
    ),
    [appState.music.currentSong?.id, handleSelectSong, selectingSongId]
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
        {/* ── Search Header ───────────────────────────────── */}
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
            placeholder={`Search ${
              selectedSource === 'spotify'
                ? 'Spotify tracks…'
                : selectedSource === 'youtube'
                ? 'YouTube Music…'
                : 'Audius tracks…'
            }`}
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
            <AppIcon name="close" size={18} color={colors.onSurfaceVariant} />
          </TouchableOpacity>
        </View>

        {/* ── Source Selector Tabs ────────────────────────── */}
        <View
          style={[
            styles.tabsRow,
            {
              backgroundColor: isDark ? '#111827' : '#F3F4F6',
              borderBottomColor: colors.divider,
            },
          ]}
        >
          <TouchableOpacity
            style={[
              styles.tabBtn,
              { flexDirection: 'row', alignItems: 'center' },
              selectedSource === 'audius' && [
                styles.tabBtnActive,
                { backgroundColor: colors.primary },
              ],
            ]}
            onPress={() => handleSelectSourceTab('audius')}
          >
            <AppIcon
              name="music"
              size={14}
              color={selectedSource === 'audius' ? '#FFFFFF' : colors.onSurfaceVariant}
              style={{ marginRight: 6 }}
            />
            <Text
              style={[
                styles.tabBtnText,
                {
                  color:
                    selectedSource === 'audius'
                      ? '#FFFFFF'
                      : colors.onSurfaceVariant,
                },
              ]}
            >
              Audius (Free)
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[
              styles.tabBtn,
              { flexDirection: 'row', alignItems: 'center' },
              selectedSource === 'spotify' && [
                styles.tabBtnActive,
                { backgroundColor: '#1DB954' },
              ],
            ]}
            onPress={() => handleSelectSourceTab('spotify')}
          >
            <AppIcon
              name="music"
              size={14}
              color={selectedSource === 'spotify' ? '#FFFFFF' : '#1DB954'}
              style={{ marginRight: 6 }}
            />
            <Text
              style={[
                styles.tabBtnText,
                {
                  color:
                    selectedSource === 'spotify'
                      ? '#FFFFFF'
                      : colors.onSurfaceVariant,
                },
              ]}
            >
              Spotify {isPro ? '' : 'Pro'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[
              styles.tabBtn,
              { flexDirection: 'row', alignItems: 'center' },
              selectedSource === 'youtube' && [
                styles.tabBtnActive,
                { backgroundColor: '#EF4444' },
              ],
            ]}
            onPress={() => handleSelectSourceTab('youtube')}
          >
            <AppIcon
              name="play"
              size={14}
              color={selectedSource === 'youtube' ? '#FFFFFF' : '#EF4444'}
              style={{ marginRight: 6 }}
            />
            <Text
              style={[
                styles.tabBtnText,
                {
                  color:
                    selectedSource === 'youtube'
                      ? '#FFFFFF'
                      : colors.onSurfaceVariant,
                },
              ]}
            >
              YouTube {isPro ? '' : 'Pro'}
            </Text>
          </TouchableOpacity>
        </View>

        {/* ── Spotify Not Connected Prompt ────────────────── */}
        {selectedSource === 'spotify' && !spotifyLinked && (
          <View style={styles.connectPromptContainer}>
            <Text style={[styles.connectPromptTitle, { color: colors.onSurface }]}>
              Connect Your Spotify Account
            </Text>
            <Text
              style={[
                styles.connectPromptSubtitle,
                { color: colors.onSurfaceVariant },
              ]}
            >
              Stream any song in sync with your driving partner. Requires an active
              Spotify Premium account.
            </Text>
            <TouchableOpacity
              style={[styles.connectSpotifyBtn, { opacity: connectingSpotify ? 0.7 : 1 }]}
              onPress={handleConnectSpotify}
              disabled={connectingSpotify}
            >
              {connectingSpotify ? (
                <ActivityIndicator color="#FFFFFF" size="small" />
              ) : (
                <Text style={styles.connectSpotifyBtnText}>
                  Connect with Spotify
                </Text>
              )}
            </TouchableOpacity>
          </View>
        )}

        {/* ── States ──────────────────────────────────────── */}
        {loading && (
          <View style={styles.centered}>
            <ActivityIndicator color={colors.primary} size="large" />
            <Text style={[styles.searchingText, { color: colors.onSurfaceVariant }]}>
              Searching {selectedSource === 'spotify' ? 'Spotify' : selectedSource === 'youtube' ? 'YouTube Music' : 'Audius'} for &quot;{query}&quot;…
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
            keyExtractor={(item) => `${item.source || selectedSource}:${item.id}`}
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

      {/* Pro Subscription Paywall Modal */}
      <ProPaywallModal
        visible={paywallOpen}
        onClose={() => setPaywallOpen(false)}
        onSuccess={() => {
          setIsPro(true);
          const target = pendingSourceTabRef.current || 'spotify';
          pendingSourceTabRef.current = null;
          handleSelectSourceTab(target);
        }}
      />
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
  tabsRow: {
    flexDirection: 'row',
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.xs,
    gap: Spacing.xs,
    borderBottomWidth: 1,
  },
  tabBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: BorderRadius.md,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabBtnActive: {
    shadowColor: '#000',
    shadowOpacity: 0.1,
    shadowRadius: 2,
    elevation: 2,
  },
  tabBtnText: {
    fontSize: 12,
    fontWeight: '700',
  },
  connectPromptContainer: {
    margin: Spacing.lg,
    padding: Spacing.lg,
    borderRadius: BorderRadius.lg,
    backgroundColor: '#1DB95415',
    borderWidth: 1,
    borderColor: '#1DB95440',
    alignItems: 'center',
  },
  connectPromptTitle: {
    fontSize: 16,
    fontWeight: '700',
    marginBottom: 4,
  },
  connectPromptSubtitle: {
    fontSize: 12,
    textAlign: 'center',
    lineHeight: 16,
    marginBottom: Spacing.md,
  },
  connectSpotifyBtn: {
    backgroundColor: '#1DB954',
    paddingVertical: 10,
    paddingHorizontal: 20,
    borderRadius: BorderRadius.full,
  },
  connectSpotifyBtnText: {
    color: '#FFFFFF',
    fontWeight: '700',
    fontSize: 13,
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
    paddingHorizontal: Spacing.lg,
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
