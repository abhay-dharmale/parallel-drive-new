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
  BackHandler,
  Keyboard,
} from 'react-native';
import { Image, ImageStyle } from 'expo-image';
import Slider from '@react-native-community/slider';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { LinearGradient } from 'expo-linear-gradient';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { useNotification } from '../context/NotificationContext';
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
import YouTubePlayerHost from './YouTubePlayerHost';
import WaveformSyncVisual from './WaveformSyncVisual';
import ProPaywallModal from './ProPaywallModal';
import AppIcon from './AppIcon';
import { isProUser } from '../services/purchaseService';
import {
  isSpotifyConnected,
  connectSpotify,
  getValidSpotifyAccessToken,
  clearSpotifyTokens,
} from '../services/music/spotifyAuthService';

export type MusicSource = 'audius' | 'spotify' | 'youtube';

// In-memory query cache for instant search results
const searchCache = new Map<string, Song[]>();
const MAX_SEARCH_CACHE = 120;

// In-memory cache for top trending hits partitioned by source with 10-min TTL
interface CacheEntry {
  data: Song[];
  timestamp: number;
}
const topHitsCache = new Map<MusicSource, CacheEntry>();
const TOP_HITS_TTL_MS = 10 * 60 * 1000; // 10 minutes

function cleanHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

export interface MusicTabPreviewProps {
  initialSource?: MusicSource;
  previewCurrentSong?: Song | null;
  previewIsPlaying?: boolean;
  previewSyncStatus?: 'idle' | 'syncing' | 'synced' | 'degraded';
  previewProgressMs?: number;
  previewDurationMs?: number;
  previewPartnerName?: string;
  previewResults?: Song[];
  previewIsPro?: boolean;
}

export default function MusicTab({ previewOverrides }: { previewOverrides?: MusicTabPreviewProps } = {}): React.ReactElement {
  const { colors, isDark } = useTheme();
  const appState = useAppState();
  const dispatch = useAppDispatch();
  const channel = useChannel();
  const { notify } = useNotification();

  const [selectedSource, setSelectedSource] = useState<MusicSource>(previewOverrides?.initialSource ?? 'audius');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Song[]>(previewOverrides?.previewResults ?? []);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [loadingAudioId, setLoadingAudioId] = useState<string | null>(null);
  const [seekDragging, setSeekDragging] = useState(false);
  const [seekValue, setSeekValue] = useState(0);
  const [isSearchFocused, setIsSearchFocused] = useState(false);

  const [isPro, setIsPro] = useState(previewOverrides?.previewIsPro ?? false);
  const [paywallOpen, setPaywallOpen] = useState(false);
  const [spotifyLinked, setSpotifyLinked] = useState(false);
  const [connectingSpotify, setConnectingSpotify] = useState(false);

  const { music, partner, user, alwaysAllowMusic, session } = appState;
  const currentSong = previewOverrides?.previewCurrentSong !== undefined ? previewOverrides.previewCurrentSong : music.currentSong;
  const isPlaying = previewOverrides?.previewIsPlaying !== undefined ? previewOverrides.previewIsPlaying : music.isPlaying;
  const positionMs = previewOverrides?.previewProgressMs !== undefined ? previewOverrides.previewProgressMs : music.positionMs;
  const durationMs = previewOverrides?.previewDurationMs !== undefined ? previewOverrides.previewDurationMs : music.durationMs;
  const syncStatus = previewOverrides?.previewSyncStatus !== undefined ? previewOverrides.previewSyncStatus : music.syncStatus;
  const effectivePartnerName = previewOverrides?.previewPartnerName ?? partner?.displayName ?? 'Riya';
  const { activeEventId, tickAuthorityUserId, eventSeq } = music;

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const searchRequestIdRef = useRef(0);
  const audioUrlCache = useRef<Record<string, string>>({});
  const selectionGenerationRef = useRef(0);
  const trackStatusGenerationRef = useRef(0);

  // Check Pro and Spotify connection on mount
  useEffect(() => {
    isProUser().then(setIsPro);
    isSpotifyConnected().then(setSpotifyLinked);
  }, []);

  // Handle hardware Back button to dismiss search focus first
  useEffect(() => {
    const onBackPress = () => {
      if (isSearchFocused) {
        setIsSearchFocused(false);
        Keyboard.dismiss();
        return true;
      }
      return false;
    };

    const backSub = BackHandler.addEventListener('hardwareBackPress', onBackPress);
    const kbSub = Keyboard.addListener('keyboardDidHide', () => {
      setIsSearchFocused(false);
    });

    return () => {
      backSub.remove();
      kbSub.remove();
    };
  }, [isSearchFocused]);

  // Auto-switch tab to incoming song's source if user is not actively searching
  useEffect(() => {
    if (currentSong?.source && currentSong.source !== selectedSource && !isSearchFocused && !query) {
      setSelectedSource(currentSong.source);
    }
  }, [currentSong?.id, currentSong?.source]);

  // Load default trending songs for Audius, Spotify, & YouTube (with in-memory TTL caching)
  useEffect(() => {
    if (results.length === 0 && !query) {
      const cached = topHitsCache.get(selectedSource);
      if (cached && Date.now() - cached.timestamp < TOP_HITS_TTL_MS && cached.data.length > 0) {
        setResults(cached.data);
        return;
      }

      if (selectedSource === 'audius') {
        setSearching(true);
        authFetch('/api/music/search?q=trending&source=audius')
          .then((r) => r.json())
          .then((songs) => {
            if (Array.isArray(songs)) {
              const sliced = songs.slice(0, 15);
              topHitsCache.set('audius', { data: sliced, timestamp: Date.now() });
              setResults(sliced);
            }
          })
          .catch(() => {})
          .finally(() => setSearching(false));
      } else if (selectedSource === 'youtube') {
        setSearching(true);
        authFetch('/api/music/search?q=top%20hits&source=youtube')
          .then((r) => r.json())
          .then((songs) => {
            if (Array.isArray(songs)) {
              const sliced = songs.slice(0, 15);
              topHitsCache.set('youtube', { data: sliced, timestamp: Date.now() });
              setResults(sliced);
            }
          })
          .catch(() => {})
          .finally(() => setSearching(false));
      } else if (selectedSource === 'spotify') {
        setSearching(true);
        const populateFallbackSpotifyTracks = () => {
          fetch('https://itunes.apple.com/search?term=Bollywood+Top+Hits&entity=song&limit=15&country=IN')
            .then((r) => r.json())
            .then((data) => {
              if (Array.isArray(data.results) && data.results.length > 0) {
                const mapped = data.results.map((item: any) => ({
                  id: String(item.trackId || item.collectionId),
                  title: item.trackName || item.collectionName || 'Track',
                  artist: item.artistName || 'Artist',
                  thumbnail: (item.artworkUrl100 || '').replace('100x100bb', '600x600bb'),
                  duration: Math.round((item.trackTimeMillis || 180000) / 1000),
                  source: 'spotify' as const,
                  uri: `spotify:track:${item.trackId}`,
                  audioUrl: item.previewUrl || undefined,
                }));
                topHitsCache.set('spotify', { data: mapped, timestamp: Date.now() });
                setResults(mapped);
              } else {
                authFetch('/api/music/search?q=top%20hits&source=audius')
                  .then((r) => r.json())
                  .then((songs) => {
                    if (Array.isArray(songs)) {
                      const sliced = songs.slice(0, 15);
                      topHitsCache.set('spotify', { data: sliced, timestamp: Date.now() });
                      setResults(sliced);
                    }
                  })
                  .catch(() => {});
              }
            })
            .catch(() => {
              authFetch('/api/music/search?q=top%20hits&source=audius')
                .then((r) => r.json())
                .then((songs) => {
                  if (Array.isArray(songs)) {
                    const sliced = songs.slice(0, 15);
                    topHitsCache.set('spotify', { data: sliced, timestamp: Date.now() });
                    setResults(sliced);
                  }
                })
                .catch(() => {});
            })
            .finally(() => setSearching(false));
        };

        getValidSpotifyAccessToken().then(async (token) => {
          if (!token) {
            populateFallbackSpotifyTracks();
            return;
          }
          try {
            const res = await fetch(
              'https://api.spotify.com/v1/search?q=top%20hits&type=track&limit=15&market=IN',
              { headers: { Authorization: `Bearer ${token}` } }
            );
            if (res.ok) {
              const data = await res.json();
              const songs = (data.tracks?.items || []).map((item: any) => ({
                id: item.id,
                title: item.name,
                artist: item.artists?.map((a: any) => a.name).join(', ') || 'Artist',
                thumbnail: item.album?.images?.[0]?.url || '',
                duration: Math.round((item.duration_ms || 0) / 1000),
                source: 'spotify' as const,
                uri: item.uri,
                audioUrl: item.preview_url || undefined,
              }));
              if (songs.length > 0) {
                topHitsCache.set('spotify', { data: songs, timestamp: Date.now() });
                setResults(songs);
                setSearching(false);
                return;
              }
            }
          } catch {}
          populateFallbackSpotifyTracks();
        });
      }
    }
  }, [selectedSource, results.length, query, spotifyLinked]);

  // Debounced Search Handler
  const handleQueryChange = useCallback(
    (text: string) => {
      setQuery(text);
      setSearchError(null);

      if (debounceTimerRef.current) clearTimeout(debounceTimerRef.current);
      if (abortControllerRef.current) abortControllerRef.current.abort();

      const trimmed = text.trim();
      if (trimmed.length < 2) {
        setResults([]);
        setSearching(false);
        return;
      }

      const cacheKey = `${selectedSource}:${trimmed.toLowerCase()}`;
      const cached = searchCache.get(cacheKey);
      if (cached && cached.length > 0) {
        setResults(cached);
        setSearching(false);
        return;
      }

      setSearching(true);
      const reqId = ++searchRequestIdRef.current;
      const controller = new AbortController();
      abortControllerRef.current = controller;

      debounceTimerRef.current = setTimeout(async () => {
        try {
          let songs: Song[] = [];

          if (selectedSource === 'spotify') {
            let token = await getValidSpotifyAccessToken();
            let spotifySongs: Song[] = [];

            if (token) {
              try {
                const searchUrl = `https://api.spotify.com/v1/search?q=${encodeURIComponent(
                  trimmed
                )}&type=track&limit=25&market=IN`;
                let res = await fetch(searchUrl, {
                  headers: { Authorization: `Bearer ${token}` },
                  signal: controller.signal,
                });

                if (reqId !== searchRequestIdRef.current) return;

                // Auto-refresh token and retry once if 401 Unauthorized occurs
                if (res.status === 401) {
                  token = await getValidSpotifyAccessToken();
                  if (token) {
                    res = await fetch(searchUrl, {
                      headers: { Authorization: `Bearer ${token}` },
                      signal: controller.signal,
                    });
                  }
                }

                if (res.ok) {
                  const data = await res.json();
                  spotifySongs = (data.tracks?.items || []).map((item: any) => ({
                    id: item.id,
                    title: item.name,
                    artist: item.artists?.map((a: any) => a.name).join(', ') || 'Artist',
                    thumbnail: item.album?.images?.[0]?.url || '',
                    duration: Math.round((item.duration_ms || 0) / 1000),
                    source: 'spotify' as const,
                    uri: item.uri,
                    audioUrl: item.preview_url || undefined,
                  }));
                }
              } catch (e) {
                console.warn('[Spotify search error]:', e);
              }
            }

            if (reqId !== searchRequestIdRef.current) return;

            if (spotifySongs.length > 0) {
              songs = spotifySongs;
            } else {
              // High-fidelity fallback: query regional and global music catalog (iTunes & YouTube)
              try {
                const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(
                  trimmed
                )}&entity=song&limit=25&country=IN`;
                const itunesRes = await fetch(itunesUrl, { signal: controller.signal });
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
                      uri: `spotify:track:${item.trackId}`,
                      audioUrl: item.previewUrl || undefined,
                    }));
                  }
                }
              } catch (itunesErr) {
                console.warn('[iTunes search fallback error]:', itunesErr);
              }

              // Second fallback if iTunes had no results: YouTube backend catalog
              if (songs.length === 0) {
                try {
                  const ytEndpoint = `/api/music/search?q=${encodeURIComponent(trimmed)}&source=youtube`;
                  const ytRes = await authFetch(ytEndpoint, { signal: controller.signal });
                  if (reqId !== searchRequestIdRef.current) return;
                  if (ytRes.ok) {
                    const ytData = await ytRes.json();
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
              }

              // Final fallback if both returned empty
              if (songs.length === 0) {
                try {
                  const endpoint = `/api/music/search?q=${encodeURIComponent(trimmed)}&source=audius`;
                  const response = await authFetch(endpoint, { signal: controller.signal });
                  if (reqId !== searchRequestIdRef.current) return;
                  if (response.ok) {
                    const fallbackList = await response.json();
                    songs = (Array.isArray(fallbackList) ? fallbackList : []).map((s: Song) => ({
                      ...s,
                      source: 'spotify' as const,
                      uri: `spotify:track:${s.id}`,
                    }));
                  }
                } catch {}
              }
            }
          } else if (selectedSource === 'youtube') {
            // Route through backend cached search service (server-side key + Redis cache)
            const endpoint = `/api/music/search?q=${encodeURIComponent(trimmed)}&source=youtube`;
            const res = await authFetch(endpoint, { signal: controller.signal });
            if (reqId !== searchRequestIdRef.current) return;
            if (!res.ok) throw new Error('YouTube search error');

            const data = await res.json();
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
            // Audius via backend proxy
            const endpoint = `/api/music/search?q=${encodeURIComponent(trimmed)}&source=audius`;
            const response = await authFetch(endpoint, { signal: controller.signal });
            if (reqId !== searchRequestIdRef.current) return;
            if (!response.ok) throw new Error('Search failed');
            songs = await response.json();
          }

          if (reqId !== searchRequestIdRef.current) return;

          if (searchCache.size >= MAX_SEARCH_CACHE) {
            const firstKey = searchCache.keys().next().value;
            if (firstKey) searchCache.delete(firstKey);
          }
          searchCache.set(cacheKey, songs);

          setResults(songs);
        } catch (err) {
          if (reqId === searchRequestIdRef.current && (err as Error).name !== 'AbortError') {
            console.warn('[music-search] search error:', err);
            const msg = (err as Error)?.message || 'Search failed — tap to retry';
            setSearchError(msg.includes('Spotify') ? msg : 'Search failed — tap to retry');
          }
        } finally {
          if (reqId === searchRequestIdRef.current) {
            setSearching(false);
          }
        }
      }, 250);
    },
    [selectedSource]
  );

  const handleConnectSpotify = useCallback(async () => {
    setConnectingSpotify(true);
    setSearchError(null);
    try {
      await clearSpotifyTokens();
      setSpotifyLinked(false);
      const ok = await connectSpotify();
      if (ok?.success) {
        setSpotifyLinked(true);
        setSearchError(null);
        const token = await getValidSpotifyAccessToken();
        if (token) {
          fetch('https://api.spotify.com/v1/search?q=top%20hits&type=track&limit=15', {
            headers: { Authorization: `Bearer ${token}` },
          })
            .then((r) => r.json())
            .then((data) => {
              const songs = (data.tracks?.items || []).map((item: any) => ({
                id: item.id,
                title: item.name,
                artist: item.artists?.map((a: any) => a.name).join(', ') || 'Artist',
                thumbnail: item.album?.images?.[0]?.url || '',
                duration: Math.round((item.duration_ms || 0) / 1000),
                source: 'spotify' as const,
                uri: item.uri,
              }));
              if (songs.length > 0) {
                setResults(songs);
              } else {
                authFetch('/api/music/search?q=top%20hits&source=audius')
                  .then((r) => r.json())
                  .then((fallback) => {
                    if (Array.isArray(fallback)) {
                      setResults(
                        fallback.slice(0, 15).map((s: Song) => ({
                          ...s,
                          source: 'spotify' as const,
                          uri: `spotify:track:${s.id}`,
                        }))
                      );
                    }
                  })
                  .catch(() => {});
              }
            })
            .catch(() => {
              authFetch('/api/music/search?q=top%20hits&source=audius')
                .then((r) => r.json())
                .then((fallback) => {
                  if (Array.isArray(fallback)) {
                    setResults(
                      fallback.slice(0, 15).map((s: Song) => ({
                        ...s,
                        source: 'spotify' as const,
                        uri: `spotify:track:${s.id}`,
                      }))
                    );
                  }
                })
                .catch(() => {});
            });
        }
      } else {
        setSearchError(ok?.error || 'Spotify connection cancelled. Tap here to connect.');
      }
    } catch (err: any) {
      setSearchError(err?.message || 'Spotify login failed. Tap to retry.');
    } finally {
      setConnectingSpotify(false);
    }
  }, []);

  const handleSelectSourceTab = useCallback(
    async (source: MusicSource) => {
      if (source === 'audius') {
        setSelectedSource('audius');
        setResults([]);
        setQuery('');
        return;
      }

      if (source === 'spotify') {
        const proActive = await isProUser();
        setIsPro(proActive);
        if (!proActive) {
          setPaywallOpen(true);
          return;
        }

        setSelectedSource('spotify');
        setResults([]);
        setQuery('');
        setSearchError(null);

        const linked = await isSpotifyConnected();
        setSpotifyLinked(linked);
        if (!linked) {
          await handleConnectSpotify();
        }
        return;
      }

      if (source === 'youtube') {
        const proActive = await isProUser();
        setIsPro(proActive);
        if (!proActive) {
          setPaywallOpen(true);
          return;
        }

        setSelectedSource('youtube');
        setResults([]);
        setQuery('');
        return;
      }
    },
    [selectedSource, handleConnectSpotify]
  );

  // Play / Select Track Handler
  const handleSelectSong = useCallback(
    async (song: Song) => {
      const gen = ++selectionGenerationRef.current;
      const statusGen = ++trackStatusGenerationRef.current;
      setLoadingAudioId(song.id);
      dispatch({ type: 'SET_CURRENT_SONG', payload: song });
      dispatch({ type: 'SET_SYNC_STATUS', payload: 'syncing' });

      // Dismiss search focus and keyboard on selection
      setIsSearchFocused(false);
      setQuery('');
      setResults([]);
      Keyboard.dismiss();

      try {
        let audioUrl = song.audioUrl || audioUrlCache.current[song.id] || '';

        // For non-YouTube tracks, guarantee an in-app streamable audio URL
        if (!audioUrl && song.source !== 'youtube') {
          // 1. First attempt: direct stream lookup by song.id
          try {
            const resp = await authFetch(`/api/music/play/${encodeURIComponent(song.id)}`);
            if (resp.ok) {
              const data = await resp.json();
              if (data.audioUrl) audioUrl = data.audioUrl;
            }
          } catch {}

          // 2. Second attempt: match by track title + artist in stream catalog
          if (!audioUrl) {
            try {
              const q = `${cleanHtmlEntities(song.title)} ${cleanHtmlEntities(song.artist || '')}`.trim();
              const searchResp = await authFetch(`/api/music/search?q=${encodeURIComponent(q)}&source=audius`);
              if (searchResp.ok) {
                const songs = await searchResp.json();
                if (Array.isArray(songs) && songs.length > 0) {
                  const playResp = await authFetch(`/api/music/play/${encodeURIComponent(songs[0].id)}`);
                  if (playResp.ok) {
                    const playData = await playResp.json();
                    if (playData.audioUrl) audioUrl = playData.audioUrl;
                  }
                }
              }
            } catch {}
          }

          if (audioUrl) {
            audioUrlCache.current[song.id] = audioUrl;
          }
        }

        const unifiedTrack = {
          id: song.id,
          title: cleanHtmlEntities(song.title),
          artist: cleanHtmlEntities(song.artist || ''),
          thumbnail: song.thumbnail,
          duration: song.duration,
          source: song.source || 'audius',
          audioUrl: audioUrl || undefined,
          youtubeVideoId: song.youtubeVideoId,
          uri: song.uri,
        };

        const success = await audioService.playTrack(
          unifiedTrack,
          0,
          (status: any) => {
            if (statusGen !== trackStatusGenerationRef.current) return;
            if (status.isLoaded) {
              dispatch({
                type: 'UPDATE_POSITION',
                payload: {
                  positionMs: status.positionMillis,
                  durationMs: status.durationMillis ?? song.duration * 1000,
                },
              });
              if (status.didJustFinish) {
                dispatch({ type: 'SET_PLAYING', payload: false });
                dispatch({ type: 'SET_SYNC_STATUS', payload: 'idle' });
              }
            }
          }
        );

        if (gen !== selectionGenerationRef.current) return;

        if (success) {
          dispatch({ type: 'SET_PLAYING', payload: true });
          dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
          dispatch({ type: 'SET_TICK_AUTHORITY', payload: user?.id ?? null });

          if (channel && user) {
            const nextSeq = (eventSeq || 0) + 1;
            const eventId = `music-sel-${Date.now()}`;
            dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
            dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });

            broadcastMusicInvite(
              channel,
              { ...song, audioUrl: audioUrl || undefined },
              0,
              user.displayName || 'Driver',
              user.id,
              eventId,
              nextSeq,
              0
            );
          }
        } else {
          dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
        }
      } catch (err) {
        console.warn('[music] track load error:', err);
        dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
      } finally {
        if (gen === selectionGenerationRef.current) {
          setLoadingAudioId(null);
        }
      }
    },
    [channel, user, session?.id, eventSeq, dispatch]
  );

  // Play / Pause Toggle
  const handlePlayPause = useCallback(async () => {
    if (!currentSong) return;

    try {
      if (isPlaying) {
        await audioService.pauseAudio();
        const nextSeq = (eventSeq || 0) + 1;
        dispatch({ type: 'SET_PLAYING', payload: false });
        dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });
        const pos = await audioService.getPosition();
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
        const songToPlay = currentSong;
        if (!songToPlay) return;

        const gen = ++selectionGenerationRef.current;
        const activeTrack = audioService.getActiveTrack();
        if (!activeTrack || activeTrack.songId !== songToPlay.id || activeTrack.status === 'error') {
          await handleSelectSong(songToPlay);
          return;
        }

        const resumed = await audioService.resumeAudio();
        if (gen !== selectionGenerationRef.current) return;

        if (!resumed) {
          await handleSelectSong(songToPlay);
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

  // Scrub / Seek
  const handleSeekComplete = useCallback(
    async (value: number) => {
      setSeekDragging(false);
      const ms = Math.round(value);
      if (!isFinite(ms) || ms < 0 || !currentSong) return;

      const activeTrack = audioService.getActiveTrack();
      if (!activeTrack || activeTrack.songId !== currentSong.id || activeTrack.status === 'error') {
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

  const handleToggleAlwaysAllow = useCallback(
    async (value: boolean) => {
      const prev = alwaysAllowMusic;
      dispatch({ type: 'SET_ALWAYS_ALLOW_MUSIC', payload: value });
      try {
        await AsyncStorage.setItem(ALWAYS_ALLOW_MUSIC_KEY, String(value));
      } catch (err) {
        dispatch({ type: 'SET_ALWAYS_ALLOW_MUSIC', payload: prev });
        notify({
          id: `always-allow-err-${Date.now()}`,
          type: 'app',
          priority: 'normal',
          title: 'Update Failed',
          message: 'Failed to update auto-accept setting. Reverted.',
          duration: 3500,
        });
      }
    },
    [dispatch, alwaysAllowMusic, notify]
  );

  const progressMs = seekDragging ? seekValue : positionMs;

  const renderListHeader = useCallback(() => {
    return (
      <View style={styles.listHeaderContainer}>
        {/* ── YouTube Video Player (Single persistent host, seamless across tab switches) ── */}
        {currentSong && currentSong.source === 'youtube' && !previewOverrides && (
          <View
            style={
              selectedSource === 'youtube'
                ? [
                    styles.playerWrapper,
                    styles.ytPlayerCard,
                    {
                      backgroundColor: isDark ? colors.surface : colors.surface,
                      borderColor: colors.line,
                    },
                  ]
                : styles.backgroundHostWrap
            }
          >
            {selectedSource === 'youtube' && (
              <View style={styles.syncRow}>
                <View style={styles.liveDot} />
                <Text style={[styles.syncBadgeText, { color: colors.onSurfaceVariant }]}>
                  {partner?.isConnected
                    ? syncStatus === 'synced'
                      ? `Playing in sync with ${effectivePartnerName}`
                      : syncStatus === 'syncing'
                      ? `Syncing with ${effectivePartnerName}...`
                      : 'Degraded sync'
                    : 'Playing solo'}
                </Text>
              </View>
            )}

            <YouTubePlayerHost collapsed={selectedSource !== 'youtube'} />

            {selectedSource === 'youtube' && (
              <View style={styles.ytTrackMetaBox}>
                <Text style={[styles.ytHeroTrackTitle, { color: colors.onBackground }]} numberOfLines={2}>
                  {cleanHtmlEntities(currentSong.title)}
                </Text>
                <Text style={[styles.ytAddedByText, { color: colors.onSurfaceVariant }]} numberOfLines={1}>
                  {currentSong.artist ? `${cleanHtmlEntities(currentSong.artist)} · ` : ''}Added by {partner?.isConnected ? effectivePartnerName : 'You'}
                </Text>
              </View>
            )}
          </View>
        )}

        {/* ── Audio Player Card for Audius & Spotify ── */}
        {currentSong &&
          currentSong.source !== 'youtube' &&
          selectedSource === currentSong.source && (
            <View style={styles.playerWrapper}>
              <LinearGradient
                colors={isDark ? ['#10205E', '#1B46F5'] : ['#1B46F5', '#2563EB']}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 1 }}
                style={styles.playerCard}
              >
                {/* Sync Badge */}
                <View style={styles.syncRow}>
                  <View style={styles.liveDot} />
                  <Text style={styles.syncBadgeText}>
                    {previewOverrides?.previewPartnerName || partner?.isConnected
                      ? syncStatus === 'synced'
                        ? `Playing in sync with ${effectivePartnerName}`
                        : syncStatus === 'syncing'
                        ? `Syncing with ${effectivePartnerName}...`
                        : 'Degraded sync'
                      : 'Playing solo'}
                  </Text>
                </View>

                {/* Waveform Visualization */}
                <WaveformSyncVisual
                  isPlaying={isPlaying}
                  syncStatus={syncStatus === 'idle' ? undefined : syncStatus}
                />

                {/* Song Meta */}
                <View style={styles.trackDetailsRow}>
                  <View style={styles.titleArtistBox}>
                    <Text style={styles.heroTrackTitle} numberOfLines={1}>
                      {cleanHtmlEntities(currentSong.title)}
                    </Text>
                    <Text style={styles.addedByText} numberOfLines={1}>
                      Added by {previewOverrides?.previewPartnerName || partner?.isConnected ? effectivePartnerName : 'You'}
                    </Text>
                  </View>

                  <TouchableOpacity
                    onPress={handlePlayPause}
                    style={styles.heroPlayButton}
                    activeOpacity={0.85}
                    accessibilityRole="button"
                    accessibilityLabel={isPlaying ? 'Pause' : 'Play'}
                  >
                    <AppIcon name={isPlaying ? 'pause' : 'play'} size={22} color={colors.cobalt} />
                  </TouchableOpacity>
                </View>

                {/* Scrub Slider */}
                <View style={styles.sliderBox}>
                  <Slider
                    style={styles.slider}
                    minimumValue={0}
                    maximumValue={(durationMs > 0 ? durationMs : (currentSong?.duration ? currentSong.duration * 1000 : 0)) > 0 ? (durationMs > 0 ? durationMs : (currentSong?.duration ? currentSong.duration * 1000 : 0)) : 1}
                    value={Math.min(progressMs, (durationMs > 0 ? durationMs : (currentSong?.duration ? currentSong.duration * 1000 : 0)) > 0 ? (durationMs > 0 ? durationMs : (currentSong?.duration ? currentSong.duration * 1000 : 0)) : 0)}
                    minimumTrackTintColor="#FFFFFF"
                    maximumTrackTintColor="rgba(255, 255, 255, 0.3)"
                    thumbTintColor="#FFFFFF"
                    disabled={(durationMs === 0 && (!currentSong?.duration || currentSong.duration === 0))}
                    onSlidingStart={(val) => {
                      setSeekDragging(true);
                      setSeekValue(val);
                    }}
                    onValueChange={setSeekValue}
                    onSlidingComplete={handleSeekComplete}
                    accessibilityLabel="Music progress slider"
                  />
                  <View style={styles.timeRow}>
                    <Text style={styles.timeLabel}>
                      {formatDuration(Math.floor(progressMs / 1000))}
                    </Text>
                    <Text style={styles.timeLabel}>
                      {formatDuration(Math.floor((durationMs > 0 ? durationMs : (currentSong?.duration ? currentSong.duration * 1000 : 0)) / 1000))}
                    </Text>
                  </View>
                </View>
              </LinearGradient>
            </View>
          )}

        {/* ── Spotify Connect Banner if Unlinked ── */}
        {selectedSource === 'spotify' && !spotifyLinked && (
          <TouchableOpacity
            onPress={handleConnectSpotify}
            style={[
              styles.spotifyConnectCard,
              {
                backgroundColor: isDark ? colors.surface : colors.surface,
                borderColor: colors.line,
              },
            ]}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel="Connect Spotify account"
          >
            <View style={styles.spotifyLogoBadge}>
              <AppIcon name="music" size={24} color="#1DB954" />
            </View>
            <View style={{ flex: 1, marginLeft: 14 }}>
              <Text style={[styles.spotifyConnectTitle, { color: colors.onBackground }]}>
                {connectingSpotify ? 'Connecting to Spotify...' : 'Connect Spotify'}
              </Text>
              <Text style={[styles.spotifyConnectSubtitle, { color: colors.onSurfaceVariant }]}>
                Link your account to sync full playback with Spotify
              </Text>
            </View>
            <View style={styles.spotifyConnectPill}>
              {connectingSpotify ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : (
                <Text style={styles.spotifyConnectPillText}>Connect</Text>
              )}
            </View>
          </TouchableOpacity>
        )}

        {/* ── Shared Driving Queue Row ── */}
        {currentSong && selectedSource === currentSong.source && (
          <View
            style={[
              styles.queueRow,
              {
                backgroundColor: isDark ? colors.surface : colors.surface,
                borderColor: colors.line,
              },
            ]}
          >
            <View style={styles.queueInfo}>
              <AppIcon name="queue" size={20} color={colors.cobalt} style={{ marginRight: 10 }} />
              <View>
                <Text style={[styles.queueTitle, { color: colors.onBackground }]}>
                  Up next
                </Text>
                <Text style={[styles.queueSubtitle, { color: colors.onSurfaceVariant }]}>
                  Shared driving queue
                </Text>
              </View>
            </View>

            <View style={styles.autoAcceptToggle}>
              <Text style={[styles.autoAcceptLabel, { color: colors.onSurfaceVariant }]}>
                Auto-accept
              </Text>
              <Switch
                value={alwaysAllowMusic}
                onValueChange={handleToggleAlwaysAllow}
                trackColor={{ false: colors.line, true: colors.cobalt }}
                thumbColor="#FFFFFF"
              />
            </View>
          </View>
        )}

        {/* ── Search / Connection Error Banner ── */}
        {searchError && (
          <TouchableOpacity
            onPress={() => {
              if (selectedSource === 'spotify') {
                handleConnectSpotify();
              }
            }}
            activeOpacity={0.8}
            style={[
              styles.errorBanner,
              {
                backgroundColor: isDark ? 'rgba(239, 68, 68, 0.12)' : 'rgba(239, 68, 68, 0.08)',
                borderColor: colors.error,
              },
            ]}
          >
            <Text style={[styles.errorText, { color: colors.error }]}>{searchError}</Text>
          </TouchableOpacity>
        )}

        {/* ── Section Title ── */}
        <View style={styles.sectionHeaderBox}>
          <Text style={[styles.sectionHeaderText, { color: colors.onSurfaceVariant }]}>
            {query.trim().length >= 2
              ? 'SEARCH RESULTS'
              : selectedSource === 'youtube'
              ? 'TRENDING ON YOUTUBE'
              : selectedSource === 'spotify'
              ? 'TOP SPOTIFY TRACKS'
              : 'TRENDING ON AUDIUS'}
          </Text>
        </View>
      </View>
    );
  }, [
    isDark,
    colors,
    selectedSource,
    query,
    currentSong,
    previewOverrides,
    partner?.isConnected,
    syncStatus,
    effectivePartnerName,
    isPlaying,
    durationMs,
    progressMs,
    handlePlayPause,
    handleSeekComplete,
    spotifyLinked,
    connectingSpotify,
    handleConnectSpotify,
    alwaysAllowMusic,
    handleToggleAlwaysAllow,
    searchError,
  ]);

  return (
    <View style={styles.container}>
      {/* ── Screen Heading ───────────────────────────────────────── */}
      <View style={styles.topHeader}>
        <Text style={[styles.screenHeading, { color: colors.onBackground }]}>Music</Text>
      </View>

      {/* ── 3-Segment Source Switcher Pill ───────────────────────── */}
      <View
        style={[
          styles.segmentedContainer,
          {
            backgroundColor: isDark ? colors.surface : colors.surface,
            borderColor: colors.line,
          },
        ]}
      >
        <TouchableOpacity
          onPress={() => handleSelectSourceTab('audius')}
          activeOpacity={0.8}
          style={[
            styles.segmentTab,
            selectedSource === 'audius' && {
              backgroundColor: isDark ? '#EEF2FF' : '#0A1230',
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel="Audius provider"
        >
          <Text
            style={[
              styles.segmentText,
              {
                color:
                  selectedSource === 'audius'
                    ? isDark
                      ? '#0A1230'
                      : '#FFFFFF'
                    : colors.onSurfaceVariant,
              },
            ]}
          >
            Audius
          </Text>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => handleSelectSourceTab('spotify')}
          activeOpacity={0.8}
          style={[
            styles.segmentTab,
            selectedSource === 'spotify' && {
              backgroundColor: isDark ? '#EEF2FF' : '#0A1230',
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel="Spotify provider"
        >
          <View style={styles.tabContentRow}>
            <Text
              style={[
                styles.segmentText,
                {
                  color:
                    selectedSource === 'spotify'
                      ? isDark
                        ? '#0A1230'
                        : '#FFFFFF'
                      : colors.onSurfaceVariant,
                },
              ]}
            >
              Spotify
            </Text>
            {!isPro && (
              <View style={[styles.proBadge, { backgroundColor: colors.cobalt }]}>
                <Text style={styles.proBadgeText}>PRO</Text>
              </View>
            )}
          </View>
        </TouchableOpacity>

        <TouchableOpacity
          onPress={() => handleSelectSourceTab('youtube')}
          activeOpacity={0.8}
          style={[
            styles.segmentTab,
            selectedSource === 'youtube' && {
              backgroundColor: isDark ? '#EEF2FF' : '#0A1230',
            },
          ]}
          accessibilityRole="button"
          accessibilityLabel="YouTube provider"
        >
          <View style={styles.tabContentRow}>
            <Text
              style={[
                styles.segmentText,
                {
                  color:
                    selectedSource === 'youtube'
                      ? isDark
                        ? '#0A1230'
                        : '#FFFFFF'
                      : colors.onSurfaceVariant,
                },
              ]}
            >
              YouTube
            </Text>
            {!isPro && (
              <View style={[styles.proBadge, { backgroundColor: colors.cobalt }]}>
                <Text style={styles.proBadgeText}>PRO</Text>
              </View>
            )}
          </View>
        </TouchableOpacity>
      </View>

      {/* ── Search Input as a Persistent Top Pill (Guarantees zero keyboard flicker) ── */}
      <View
        style={[
          styles.searchPill,
          {
            backgroundColor: isDark ? colors.surface : colors.surface,
            borderColor: isSearchFocused ? colors.cobalt : colors.line,
            borderWidth: isSearchFocused ? 2 : 1,
          },
        ]}
      >
        <AppIcon name="search" size={18} color={colors.outline} style={{ marginRight: 8 }} />
        <TextInput
          style={[styles.searchInput, { color: colors.onBackground }]}
          placeholder={`Search ${
            selectedSource === 'youtube'
              ? 'YouTube Music'
              : selectedSource === 'spotify'
              ? 'Spotify'
              : 'Audius'
          }`}
          placeholderTextColor={colors.outline}
          value={query}
          onChangeText={handleQueryChange}
          onFocus={() => setIsSearchFocused(true)}
          clearButtonMode="while-editing"
          accessibilityLabel="Search music"
        />
        {searching && (
          <ActivityIndicator size="small" color={colors.cobalt} style={{ marginRight: 8 }} />
        )}
      </View>

      {/* ── Unified Full-Screen Scrollable List ── */}
      <FlatList
        data={results}
        keyExtractor={(item) => `${item.source || 'song'}_${item.id}`}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        ListHeaderComponent={renderListHeader}
        contentContainerStyle={[styles.resultsListContent, { paddingBottom: 160 }]}
        scrollIndicatorInsets={{ bottom: 120 }}
        style={styles.resultsArea}
        initialNumToRender={8}
        maxToRenderPerBatch={10}
        windowSize={5}
        getItemLayout={(data, index) => ({
          length: 72,
          offset: 72 * index,
          index,
        })}
        removeClippedSubviews={Platform.OS === 'android'}
        renderItem={({ item }) => (
          <SongRow
            song={item}
            isPlaying={isPlaying && currentSong?.id === item.id}
            onPress={handleSelectSong}
          />
        )}
        ListEmptyComponent={
          !searching && query.length >= 2 ? (
            <View style={styles.emptyBox}>
              <Text style={[styles.emptyText, { color: colors.onSurfaceVariant }]}>
                No tracks found for "{query}". Try another title or artist.
              </Text>
            </View>
          ) : null
        }
      />

      <ProPaywallModal
        visible={paywallOpen}
        onClose={() => setPaywallOpen(false)}
        onSuccess={() => {
          setIsPro(true);
          setPaywallOpen(false);
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    paddingHorizontal: 26,
    paddingTop: Spacing.sm,
  },
  topHeader: {
    marginBottom: Spacing.md,
  },
  screenHeading: {
    ...Typography.screenTitle,
  },
  segmentedContainer: {
    flexDirection: 'row',
    height: 48,
    borderRadius: BorderRadius.pill,
    padding: 4,
    borderWidth: 1,
    marginBottom: Spacing.md,
  },
  segmentTab: {
    flex: 1,
    borderRadius: BorderRadius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentText: {
    fontSize: 15,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  tabContentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
  },
  proBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 8,
    marginLeft: 5,
    alignItems: 'center',
    justifyContent: 'center',
  },
  proBadgeText: {
    color: '#FFFFFF',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 0.5,
  },
  searchPill: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 54,
    borderRadius: BorderRadius.pill,
    paddingHorizontal: 16,
    marginBottom: Spacing.md,
  },
  searchIcon: {
    fontSize: 16,
    marginRight: 10,
  },
  searchInput: {
    flex: 1,
    fontSize: 16,
    fontWeight: '500',
  },
  playerWrapper: {
    marginBottom: Spacing.md,
  },
  ytPlayerCard: {
    borderRadius: BorderRadius.sheet,
    padding: 14,
    borderWidth: 1,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 10,
    elevation: 3,
  },
  ytTrackMetaBox: {
    marginTop: 8,
    paddingHorizontal: 4,
  },
  ytHeroTrackTitle: {
    fontSize: 18,
    fontWeight: '700',
    letterSpacing: -0.3,
    marginBottom: 4,
  },
  ytAddedByText: {
    fontSize: 13,
    fontWeight: '500',
  },
  spotifyConnectCard: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 16,
    borderRadius: BorderRadius.sheet,
    borderWidth: 1,
    marginBottom: Spacing.md,
  },
  spotifyLogoBadge: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(29, 185, 84, 0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  spotifyConnectTitle: {
    fontSize: 16,
    fontWeight: '700',
    letterSpacing: -0.2,
    marginBottom: 2,
  },
  spotifyConnectSubtitle: {
    fontSize: 12,
    fontWeight: '500',
    lineHeight: 16,
  },
  spotifyConnectPill: {
    backgroundColor: '#1DB954',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: BorderRadius.pill,
    marginLeft: 8,
    minWidth: 72,
    alignItems: 'center',
    justifyContent: 'center',
  },
  spotifyConnectPillText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontWeight: '700',
  },
  playerCard: {
    borderRadius: BorderRadius.sheet,
    padding: 20,
    shadowColor: '#1B46F5',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.3,
    shadowRadius: 20,
    elevation: 6,
  },
  syncRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 8,
  },
  liveDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#5CE0A8',
    marginRight: 8,
  },
  syncBadgeText: {
    color: '#EEF2FF',
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  trackDetailsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 8,
  },
  titleArtistBox: {
    flex: 1,
    marginRight: 16,
  },
  heroTrackTitle: {
    color: '#FFFFFF',
    fontSize: 22,
    fontWeight: '700',
    letterSpacing: -0.5,
    marginBottom: 4,
  },
  addedByText: {
    color: 'rgba(255, 255, 255, 0.75)',
    fontSize: 14,
    fontWeight: '500',
  },
  heroPlayButton: {
    width: 52,
    height: 52,
    borderRadius: 26,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 4,
  },
  heroPlayIcon: {
    color: '#0A1230',
    fontSize: 18,
    marginLeft: 2,
  },
  sliderBox: {
    marginTop: 14,
  },
  slider: {
    width: '100%',
    height: 28,
  },
  timeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
  },
  timeLabel: {
    color: 'rgba(255, 255, 255, 0.75)',
    fontSize: 12,
    fontWeight: '500',
  },
  queueRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 14,
    paddingHorizontal: 18,
    borderRadius: BorderRadius.tile,
    borderWidth: 1,
    marginTop: 10,
  },
  queueInfo: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  queueIcon: {
    fontSize: 20,
    marginRight: 12,
  },
  queueTitle: {
    fontSize: 15,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  queueSubtitle: {
    fontSize: 12,
  },
  autoAcceptToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  autoAcceptLabel: {
    fontSize: 13,
    fontWeight: '500',
  },
  resultsArea: {
    flex: 1,
  },
  resultsListContent: {
    paddingTop: 4,
  },
  miniPlayerBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: BorderRadius.pill,
    borderWidth: 1,
    marginBottom: Spacing.sm,
  },
  miniPlayerDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#5CE0A8',
    marginRight: 8,
  },
  miniPlayerTitle: {
    fontSize: 13,
    fontWeight: '600',
    flex: 1,
  },
  errorBanner: {
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: BorderRadius.tile,
    borderWidth: 1,
    marginBottom: Spacing.sm,
  },
  errorText: {
    fontSize: 14,
    textAlign: 'center',
  },
  listHeaderContainer: {
    paddingBottom: 4,
  },
  sectionHeaderBox: {
    paddingVertical: 10,
    marginTop: 6,
    marginBottom: 4,
  },
  sectionHeaderText: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.8,
  },
  emptyBox: {
    paddingVertical: Spacing.xxl,
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 15,
    textAlign: 'center',
    lineHeight: 22,
  },
  backgroundHostWrap: {
    position: 'absolute',
    top: -9999,
    left: -9999,
    width: 1,
    height: 1,
    opacity: 0,
  },
});
