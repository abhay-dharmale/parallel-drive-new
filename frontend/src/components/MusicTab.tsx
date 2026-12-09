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
  AppState,
} from 'react-native';
import { Image, ImageStyle } from 'expo-image';
import MusicScrubber from './MusicScrubber';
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
  getClockOffsetMs,
  acceptPendingMusicInvite,
  dismissPendingMusicInvite,
  ALWAYS_ALLOW_MUSIC_KEY,
  Song,
} from '../context/AppContext';
import { authFetch } from '../services/supabaseClient';
import * as audioService from '../services/audioPlayerService';
import { registerDriveTransportHandlers } from '../services/driveNotificationService';
import SongRow, { SONG_ROW_HEIGHT } from './SongRow';
import { formatDuration } from '../utils/proximity';
import YouTubePlayerHost from './YouTubePlayerHost';
import WaveformSyncVisual from './WaveformSyncVisual';
import { youtubeProvider } from '../services/music/YouTubeProvider';
import ProPaywallModal from './ProPaywallModal';
import AppIcon from './AppIcon';
import { isProUser } from '../services/purchaseService';
import {
  fetchAudiusTrending,
  fetchYouTubeTrending,
  fetchSpotifyTopTracks,
  searchAudiusDirect,
} from '../services/music/defaultTracks';
import {
  isSpotifyConnected,
  getSpotifyAccountSummary,
  getSpotifyClientIdHint,
  SpotifyAccountSummary,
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

// Persistent copy of the trending lists (metadata only). The in-memory
// cache dies with the app process, so the first Music-tab open of
// every drive used to wait on the network; the persisted list renders
// instantly and the fresh fetch replaces it in the background.
const TOP_HITS_STORE_PREFIX = 'pd:tophits:';

async function readPersistedTopHits(source: MusicSource): Promise<Song[] | null> {
  try {
    const raw = await AsyncStorage.getItem(`${TOP_HITS_STORE_PREFIX}${source}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed?.data) || parsed.data.length === 0) return null;
    if (Date.now() - (parsed.timestamp || 0) > 30 * 60 * 1000) return null;
    return parsed.data as Song[];
  } catch {
    return null;
  }
}

async function persistTopHits(source: MusicSource, list: Song[]): Promise<void> {
  try {
    // audioUrl is stripped on purpose: stream URLs expire in ~10
    // minutes, and a stale one is worse than none — the selection
    // path falls back to the canonical redirect URL.
    const data = list.map((song) => ({ ...song, audioUrl: undefined }));
    await AsyncStorage.setItem(
      `${TOP_HITS_STORE_PREFIX}${source}`,
      JSON.stringify({ timestamp: Date.now(), data })
    );
  } catch {}
}

/**
 * Warm the trending caches while a drive is already on screen, so the
 * first Music-tab open renders from cache instead of fetching.
 * Called by ActiveDriveScreen on mount.
 */
export async function prefetchTopHits(): Promise<void> {
  try {
    const [audius, youtube] = await Promise.all([
      fetchAudiusTrending().catch(() => [] as Song[]),
      fetchYouTubeTrending().catch(() => [] as Song[]),
    ]);
    if (audius && audius.length > 0) {
      const list = audius.slice(0, 15);
      topHitsCache.set('audius', { data: list, timestamp: Date.now() });
      void persistTopHits('audius', list);
    }
    if (youtube && youtube.length > 0) {
      const list = youtube.slice(0, 15);
      topHitsCache.set('youtube', { data: list, timestamp: Date.now() });
      void persistTopHits('youtube', list);
    }
  } catch {}
}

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
  const [spotifyNeedsReconnect, setSpotifyNeedsReconnect] = useState(false);
  // Spotify's refusal (403 with the scope present) is its own state,
  // carrying Spotify's own error message — deliberately NOT the
  // generic searchError banner, whose tap target re-runs the connect
  // flow (the one action this state exists to declare useless).
  const [spotifyForbidden, setSpotifyForbidden] = useState<string | null>(null);
  const [showStallHint, setShowStallHint] = useState(false);
  // Neutral empty-state note for a default list that loaded fine but
  // is genuinely empty (e.g. a Spotify account with no top tracks in
  // any time window). Deliberately separate from searchError: an empty
  // result is not a failure and must not render as the red banner.
  const [emptyNote, setEmptyNote] = useState<string | null>(null);
  const [spotifyAccount, setSpotifyAccount] = useState<SpotifyAccountSummary | null>(null);
  const [connectingSpotify, setConnectingSpotify] = useState(false);
  const [ytPlayerMode, setYtPlayerMode] = useState<'audio' | 'video'>('audio');

  const { music, partner, user, alwaysAllowMusic, session } = appState;
  const currentSong = previewOverrides?.previewCurrentSong !== undefined ? previewOverrides.previewCurrentSong : music.currentSong;
  const isPlaying = previewOverrides?.previewIsPlaying !== undefined ? previewOverrides.previewIsPlaying : music.isPlaying;
  const positionMs = previewOverrides?.previewProgressMs !== undefined ? previewOverrides.previewProgressMs : music.positionMs;
  const durationMs = previewOverrides?.previewDurationMs !== undefined ? previewOverrides.previewDurationMs : music.durationMs;
  const syncStatus = previewOverrides?.previewSyncStatus !== undefined ? previewOverrides.previewSyncStatus : music.syncStatus;
  const effectivePartnerName = previewOverrides?.previewPartnerName ?? partner?.displayName ?? 'Riya';
  const { activeEventId, tickAuthorityUserId, eventSeq } = music;
  const musicStateRef = useRef(music);
  musicStateRef.current = music;

  const resultsRef = useRef<Song[]>([]);
  useEffect(() => {
    resultsRef.current = results;
  }, [results]);
  const skipContextRef = useRef<Song[]>([]);
  // Latest partner-connection truth for closures created at selection
  // time (the status callback below must not auto-advance a track the
  // connected sync flow owns, even if the partner joined mid-track).
  const partnerConnectedRef = useRef(false);
  partnerConnectedRef.current = !!partner?.isConnected;
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const searchRequestIdRef = useRef(0);
  const audioUrlCache = useRef<Record<string, string>>({});
  const selectionGenerationRef = useRef(0);
  // Always-latest handleSelectSong for deferred callbacks (track-end
  // auto-advance) that live inside a selection-time closure.
  const handleSelectSongRef = useRef<((song: Song) => Promise<void>) | null>(null);
  // Solo-start escape hatch for a pending invite: assigned by the
  // selection flow when it broadcasts an invite, invoked either by the
  // invite timeout or immediately by the player card's "Play now"
  // button — the sender never sits in 'syncing' with no way out.
  const startSoloFromInviteRef = useRef<(() => void) | null>(null);
  const localResumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const getTrackArtwork = useCallback((song: Song | null): string | undefined => {
    if (!song) return undefined;
    if (song.thumbnail && song.thumbnail.trim().length > 0) return song.thumbnail;
    if (song.source === 'youtube') {
      const vid = song.youtubeVideoId || song.id;
      if (vid) return `https://img.youtube.com/vi/${vid}/hqdefault.jpg`;
    }
    return undefined;
  }, []);
  const trackStatusGenerationRef = useRef(0);

  // Check Pro and Spotify connection on mount
  useEffect(() => {
    isProUser().then(setIsPro);
    getSpotifyAccountSummary().then((summary) => {
      setSpotifyAccount(summary);
      setSpotifyLinked(Boolean(summary));
    });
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

  // Load default trending/popular songs per source (with in-memory TTL
  // caching). Each tab shows ITS OWN source's charts — previously Audius
  // searched the literal word "trending", YouTube searched a fixed phrase,
  // and Spotify silently filled with iTunes previews / Audius songs
  // labelled as Spotify. Failures now surface in the error banner instead
  // of looking like an empty list, and a generation guard stops a slow
  // previous-tab load from landing under the new tab.
  const defaultLoadGenRef = useRef(0);
  useEffect(() => {
    if (results.length === 0 && !query) {
      const cached = topHitsCache.get(selectedSource);
      if (cached && Date.now() - cached.timestamp < TOP_HITS_TTL_MS && cached.data.length > 0) {
        setResults(cached.data);
        return;
      }

      const gen = ++defaultLoadGenRef.current;
      const source = selectedSource;
      setSearching(true);
      setSearchError(null);
      setEmptyNote(null);
      setSpotifyForbidden(null);

      (async () => {
        try {
          // Instant paint from the persisted list (previous drives),
          // replaced by the fresh fetch below when it lands.
          if (source === 'audius' || source === 'youtube') {
            const persisted = await readPersistedTopHits(source);
            if (persisted && gen === defaultLoadGenRef.current) {
              setResults(persisted.slice(0, 15));
              setSearching(false);
            }
          }
          let songs: Song[] | null = [];
          let suppressEmptyError = false;
          if (source === 'audius') {
            songs = await fetchAudiusTrending();
          } else if (source === 'youtube') {
            songs = await fetchYouTubeTrending();
          } else {
            const top = await fetchSpotifyTopTracks();
            if (top.kind === 'not_connected') {
              // Not connected: the Spotify connect card in the header is
              // the correct empty state — no substitute catalog.
              setSpotifyLinked(false);
              setSpotifyAccount(null);
              setSpotifyNeedsReconnect(false);
              songs = null;
            } else if (top.kind === 'needs_reconnect') {
              // Connected before the user-top-read scope existed: the
              // account card offers a one-tap reconnect. Not an error.
              setSpotifyNeedsReconnect(true);
              suppressEmptyError = true;
              songs = [];
            } else if (top.kind === 'forbidden') {
              // The token HAS the scope but Spotify still refused
              // (403): re-consenting cannot change that answer. Show
              // Spotify's OWN error message in the dedicated box (with
              // the build's client hint) so the cause is checkable
              // against the dashboard instead of guessed.
              setSpotifyNeedsReconnect(false);
              setSpotifyForbidden(
                top.spotifyMessage ||
                  'Spotify refused the request (403) without an explanation.'
              );
              suppressEmptyError = true;
              songs = [];
            } else {
              setSpotifyNeedsReconnect(false);
              songs = top.songs;
            }
          }
          if (gen !== defaultLoadGenRef.current) return;
          const list = (songs ?? []).slice(0, 15);
          if (list.length > 0) {
            topHitsCache.set(source, { data: list, timestamp: Date.now() });
            setResults(list);
            if (source === 'audius' || source === 'youtube') {
              void persistTopHits(source, list);
            }
            if (source === 'audius') {
              // Warm the stream-URL cache for the top rows while the
              // user is still deciding — a tap then hands the native
              // player a resolved URL (or the song's own audioUrl from
              // the backend payload) instead of paying the redirect
              // chain at tap time. Fire-and-forget; failures are silent.
              for (const s of list.slice(0, 5)) {
                if (s.audioUrl) {
                  audioUrlCache.current[s.id] = s.audioUrl;
                } else if (!audioUrlCache.current[s.id]) {
                  authFetch(`/api/music/play/${encodeURIComponent(s.id)}`, {
                    timeoutMs: 8000,
                  })
                    .then(async (res) => {
                      if (!res.ok) return;
                      const data = await res.json().catch(() => null);
                      const url = (data as any)?.audioUrl || (data as any)?.streamUrl;
                      if (typeof url === 'string' && url) {
                        audioUrlCache.current[s.id] = url;
                      }
                    })
                    .catch(() => {});
                }
              }
            }
          } else if (songs !== null && !suppressEmptyError) {
            if (source === 'spotify') {
              // Loaded fine, genuinely empty (no top tracks in ANY
              // time window after the fallback chain): a neutral empty
              // state, not the red failure banner.
              setEmptyNote('No top tracks yet on this account — search to play something');
            } else {
              setSearchError('Could not load trending right now — pull a search or try again.');
            }
          }
        } catch {
          if (gen !== defaultLoadGenRef.current) return;
          setSearchError('Could not load trending right now — check your connection and try again.');
        } finally {
          if (gen === defaultLoadGenRef.current) {
            setSearching(false);
          }
        }
      })();
    }
  }, [selectedSource, results.length, query, spotifyLinked]);

  // Stall hint: 'syncing' that outlasts a few seconds stops being a
  // loading state and starts being a mystery — the player card then
  // names what the player is actually doing, so a stuck start
  // explains itself on screen instead of sitting on grey dots.
  useEffect(() => {
    if (syncStatus !== 'syncing') {
      setShowStallHint(false);
      return;
    }
    const t = setTimeout(() => setShowStallHint(true), 6000);
    return () => clearTimeout(t);
  }, [syncStatus]);

  // Debounced Search Handler
  const handleQueryChange = useCallback(
    (text: string) => {
      setQuery(text);
      setSearchError(null);
      setEmptyNote(null);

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
                // (force the refresh — a revoked-but-unexpired token would
                // otherwise be returned unchanged and 401 identically)
                if (res.status === 401) {
                  token = await getValidSpotifyAccessToken(true);
                  if (token) {
                    res = await fetch(searchUrl, {
                      headers: { Authorization: `Bearer ${token}` },
                      signal: controller.signal,
                    });
                  }
                }

                if (res.ok) {
                  const data = await res.json();
                  spotifySongs = (data.tracks?.items || []).map((item: any) => {
                    // Rows render artwork at 44px — pick the smallest album
                    // image ≥100px instead of the largest (usually 640px).
                    const imgs: any[] = item.album?.images || [];
                    const thumb =
                      [...imgs].reverse().find((im: any) => (im.width ?? 0) >= 100)?.url ||
                      imgs[imgs.length - 1]?.url ||
                      '';
                    return {
                      id: item.id,
                      title: item.name,
                      artist: item.artists?.map((a: any) => a.name).join(', ') || 'Artist',
                      thumbnail: thumb,
                      duration: Math.round((item.duration_ms || 0) / 1000),
                      source: 'spotify' as const,
                      uri: item.uri,
                    };
                  });
                }
              } catch (e) {
                console.warn('[Spotify search error]:', e);
              }
            }

            if (reqId !== searchRequestIdRef.current) return;

            if (spotifySongs.length > 0) {
              songs = spotifySongs;
            } else {
              // Prefetch the slower fallbacks CONCURRENTLY: the chain below
              // used to await YouTube, then iTunes, then Audius in sequence,
              // so a search with no Spotify results paid the sum of all
              // three latencies. Now they race and we take the first
              // non-empty source in priority order (YouTube > iTunes > Audius).
              const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(
                trimmed
              )}&entity=song&limit=25&country=IN`;
              const itunesRawPromise = fetch(itunesUrl, { signal: controller.signal })
                .then((r) => (r.ok ? r.json() : null))
                .catch(() => null);
              const audiusRawPromise = authFetch(
                `/api/music/search?q=${encodeURIComponent(trimmed)}&source=audius`,
                { signal: controller.signal }
              )
                .then((r) => (r.ok ? r.json() : null))
                .catch(() => null);

              // High-fidelity fallback: query YouTube backend catalog first for latest releases & movie soundtracks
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
              } catch (ytErr) {
                console.warn('[YouTube fallback search error]:', ytErr);
              }

              // Additional regional music catalog fallback if YouTube returned empty
              // (fetch already in flight — see prefetch above; artwork stays
              // at 100px, the row renders it at 44px — the old code rewrote
              // it to 600x600, wasting bandwidth and decode time per row)
              if (songs.length === 0) {
                try {
                  const itunesData = await itunesRawPromise;
                  if (reqId !== searchRequestIdRef.current) return;
                  if (itunesData && Array.isArray(itunesData.results) && itunesData.results.length > 0) {
                    songs = itunesData.results.map((item: any) => ({
                      id: String(item.trackId || item.collectionId),
                      title: item.trackName || item.collectionName || 'Track',
                      artist: item.artistName || 'Artist',
                      thumbnail: item.artworkUrl100 || '',
                      duration: Math.round((item.trackTimeMillis || 180000) / 1000),
                      audioUrl: item.previewUrl || undefined,
                      source: 'spotify' as const,
                      uri: `spotify:track:${item.trackId}`,
                    }));
                  }
                } catch (itunesErr) {
                  console.warn('[iTunes search fallback error]:', itunesErr);
                }
              }

              // Final fallback if both returned empty (also prefetched)
              if (songs.length === 0) {
                try {
                  const fallbackList = await audiusRawPromise;
                  if (reqId !== searchRequestIdRef.current) return;
                  songs = (Array.isArray(fallbackList) ? fallbackList : []).map((s: Song) => ({
                    ...s,
                    source: 'spotify' as const,
                    uri: `spotify:track:${s.id}`,
                  }));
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
            // Audius via backend proxy, with a DIRECT Audius API fallback:
            // the backend→Audius hop failing (timeout/stale deploy) used to
            // mean "nothing loads" even though Audius itself was healthy.
            const endpoint = `/api/music/search?q=${encodeURIComponent(trimmed)}&source=audius`;
            let backendSongs: Song[] = [];
            let backendFailed = false;
            try {
              const response = await authFetch(endpoint, { signal: controller.signal });
              if (reqId !== searchRequestIdRef.current) return;
              if (!response.ok) throw new Error('Search failed');
              backendSongs = await response.json();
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

  const connectingSpotifyRef = useRef(false);
  const handleConnectSpotify = useCallback(async () => {
    if (connectingSpotifyRef.current) return;
    connectingSpotifyRef.current = true;
    setConnectingSpotify(true);
    setSearchError(null);
    setSpotifyForbidden(null);
    try {
      await clearSpotifyTokens();
      setSpotifyLinked(false);
      setSpotifyAccount(null);
      const ok = await connectSpotify();
      if (ok?.success) {
        const summary = await getSpotifyAccountSummary();
        setSpotifyAccount(summary);
        setSpotifyLinked(true);
        // Clear the reconnect flag explicitly: previously this relied
        // on the loader re-running and returning ok, so any non-ok
        // loader result left the Reconnect pill stuck on screen even
        // with healthy fresh tokens.
        setSpotifyNeedsReconnect(false);
        setSearchError(null);
        setEmptyNote(null);
        setSpotifyForbidden(null);
        if (ok.product && ok.product !== 'premium') {
          notify({
            id: `spotify-free-${Date.now()}`,
            type: 'app',
            priority: 'normal',
            title: 'Spotify Connected (Free Tier)',
            message: 'Remote Spotify Connect requires Premium; tracks will stream in-app automatically.',
            duration: 4500,
          });
        }
        // Load Spotify's own popular list via the shared loader. The old
        // code fell back to Audius songs explicitly RELABELLED as Spotify
        // (with fabricated spotify:track: URIs) whenever the Spotify call
        // came back empty — that substitution is gone. Clearing results
        // re-fires the default loader for the spotify tab; also drop any
        // stale cached list first.
        topHitsCache.delete('spotify');
        if (selectedSource === 'spotify' && !query) {
          setResults([]);
        }
      } else if (ok?.error) {
        setSearchError(ok.error);
      } else {
        // Dismissed or cancelled by user — do not show error banner
        setSearchError(null);
      }
    } catch (err: any) {
      setSearchError(err?.message || 'Spotify login failed. Tap to retry.');
    } finally {
      connectingSpotifyRef.current = false;
      setConnectingSpotify(false);
    }
  }, [notify, selectedSource, query]);

  // Abandoned-OAuth watchdog: closing the Spotify Custom Tab with its
  // X delivers no redirect and, on Android, the auth-session promise
  // can stay pending long after the user is back in the app — the
  // "Connecting to Spotify..." pill kept spinning with nobody home.
  // When the app returns to the foreground mid-connect, give the
  // redirect a short grace window to land, then clear the spinner.
  // The connect attempt itself is untouched: if it later resolves,
  // its own finally + state updates still apply.
  useEffect(() => {
    if (!connectingSpotify) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          connectingSpotifyRef.current = false;
          setConnectingSpotify(false);
        }, 3000);
      }
    });
    return () => {
      sub.remove();
      if (timer) clearTimeout(timer);
    };
  }, [connectingSpotify]);

  const handleDisconnectSpotify = useCallback(async () => {
    await clearSpotifyTokens();
    setSpotifyLinked(false);
    setSpotifyAccount(null);
    setSpotifyNeedsReconnect(false);
    setSearchError(null);
    setEmptyNote(null);
    topHitsCache.delete('spotify');
  }, []);

  const handleSelectSourceTab = useCallback(
    async (source: MusicSource) => {
      setSearchError(null);
      setEmptyNote(null);
      setSpotifyForbidden(null);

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

        const summary = await getSpotifyAccountSummary();
        setSpotifyAccount(summary);
        setSpotifyLinked(Boolean(summary));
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
    [selectedSource]
  );

  // Play / Select Track Handler
  const handleSelectSong = useCallback(
    async (song: Song) => {
      const gen = ++selectionGenerationRef.current;
      const statusGen = ++trackStatusGenerationRef.current;
      setLoadingAudioId(song.id);
      // A fresh user selection always routes normally (PR #23): any
      // background-safe override left over from the previous track
      // dies here — even when the same song is re-tapped, since the
      // reducer's same-song survival rule exists for the migration
      // handshake's own re-dispatches, not for user picks.
      dispatch({ type: 'SET_PATH_OVERRIDE', payload: null });
      dispatch({ type: 'SET_CURRENT_SONG', payload: song });
      dispatch({ type: 'SET_SYNC_STATUS', payload: 'syncing' });

      // Remember the list this song was picked from — Skip next/prev must
      // cycle THAT list. (Selection used to clear the results, after which
      // skip cycled whatever trending list refilled the tab, and the
      // tapped row vanished before its loading spinner could ever show.
      // Results now stay put; only the keyboard is dismissed.)
      if (resultsRef.current.length > 0) {
        skipContextRef.current = resultsRef.current;
      }

      // Dismiss search focus and keyboard on selection
      setIsSearchFocused(false);
      Keyboard.dismiss();

      try {
        // For non-YouTube tracks, prefer full-length Audius/YouTube streams over 30s previews
        let audioUrl = '';
        let resolvedYoutubeVideoId = song.youtubeVideoId;
        if (song.source === 'audius') {
          audioUrl = song.audioUrl || audioUrlCache.current[song.id] || '';
          if (!audioUrl) {
            // AUDIUS FAST PATH: prepare immediately against the public
            // Audius stream URL instead of the old serial chain of up to
            // four 30s backend round-trips (play → search → play →
            // YouTube cross-match) that ran BEFORE prepare and made a
            // tap take 20s+. The provider resolves this same URL, and
            // the invite below carries it so the partner prepares the
            // identical stream. A cached backend-resolved URL (when one
            // exists) still wins, as it points straight at a content
            // node.
            audioUrl = `https://api.audius.co/v1/tracks/${encodeURIComponent(song.id)}/stream?app_name=ParallelDrive`;
          }
          // An Audius track must never be rerouted to the YouTube
          // provider by a stray cross-match id.
          resolvedYoutubeVideoId = undefined;
        }

        if (!audioUrl && song.source !== 'youtube' && song.source !== 'audius') {
          const cleanTitle = cleanHtmlEntities(song.title).replace(/\([^)]*\)/g, '').trim();
          const primaryArtist = cleanHtmlEntities(song.artist || '')
            .split(/[,&]|feat\.?/i)[0]
            .trim();
          const cleanQuery = `${cleanTitle} ${primaryArtist}`.trim();

          // (This chain now serves Spotify-source tracks only — Audius
          // tracks take the direct-stream fast path above.)

          // 2. Match full-length stream in Audius catalog
          if (!audioUrl && cleanQuery) {
            try {
              const searchResp = await authFetch(`/api/music/search?q=${encodeURIComponent(cleanQuery)}&source=audius`, { timeoutMs: 8000 });
              if (searchResp.ok) {
                const songs = await searchResp.json();
                if (Array.isArray(songs) && songs.length > 0) {
                  const playResp = await authFetch(`/api/music/play/${encodeURIComponent(songs[0].id)}`, { timeoutMs: 8000 });
                  if (playResp.ok) {
                    const playData = await playResp.json();
                    if (playData.audioUrl) audioUrl = playData.audioUrl;
                  }
                }
              }
            } catch {}
          }

          // 3. Match full-length track in YouTube catalog
          if (!audioUrl && !resolvedYoutubeVideoId && cleanQuery) {
            try {
              const ytResp = await authFetch(`/api/music/search?q=${encodeURIComponent(cleanQuery)}&source=youtube`, { timeoutMs: 8000 });
              if (ytResp.ok) {
                const ytSongs = await ytResp.json();
                if (Array.isArray(ytSongs) && ytSongs.length > 0) {
                  resolvedYoutubeVideoId = ytSongs[0].youtubeVideoId || ytSongs[0].id;
                }
              }
            } catch {}
          }

          // 4. Last-resort fallback to preview clip URL if full-length resolution failed
          if (!audioUrl && !resolvedYoutubeVideoId && song.audioUrl) {
            audioUrl = song.audioUrl;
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
          source: song.source || (resolvedYoutubeVideoId ? ('youtube' as const) : 'audius'),
          audioUrl: audioUrl || undefined,
          youtubeVideoId: resolvedYoutubeVideoId,
          uri: song.uri,
        };

        // Ensure store song always carries resolved youtubeVideoId/audioUrl BEFORE player prepares/mounts
        dispatch({ type: 'SET_CURRENT_SONG', payload: unifiedTrack });

        let reportedPlaybackErr = false;
        const onStatusUpdate = (status: any) => {
          if (statusGen !== trackStatusGenerationRef.current) return;
          // Drop status events belonging to a different song: the
          // providers share one native player + callback slot, and stale
          // events used to leak the previous track's duration into this
          // track's scrubber (the 4:58 → 2:55 → 2:05 artefact).
          if (status.songId && status.songId !== song.id) return;
          if (!status.isLoaded && !status.playing) {
            dispatch({ type: 'SET_PLAYING', payload: false });
            dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
            if (!reportedPlaybackErr) {
              reportedPlaybackErr = true;
              // Use the provider's actual error when there is one:
              // every YouTube failure used to be labelled "uploader
              // restricted the embed", including plain load timeouts,
              // which sent diagnosis in the wrong direction.
              const errText = typeof status.error === 'string' ? status.error : '';
              const isEmbedBlock = /embed|101|150/i.test(errText);
              notify({
                id: `music-err-${Date.now()}`,
                type: 'music',
                priority: 'normal',
                title: 'Track Unavailable',
                message: isEmbedBlock
                  ? 'The uploader disabled in-app playback for this video. Try another track.'
                  : unifiedTrack.youtubeVideoId
                    ? 'YouTube could not play this video. Try another track.'
                    : 'Could not stream this track. Try another song.',
                duration: 3500,
              });
            }
            return;
          }
          if (status.isLoaded) {
            // A confirmed 'playing' report clears any earlier error
            // state: a slow-starting player that began at 3–4s used to
            // leave the UI stuck on the red error dots forever, because
            // nothing ever moved syncStatus back out of 'error'.
            if (status.playing === true) {
              dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
            }
            dispatch({
              type: 'UPDATE_POSITION',
              payload: {
                positionMs: status.positionMillis,
                // The confirmed track's own native duration wins; the
                // metadata duration is only the pre-load placeholder.
                durationMs:
                  status.durationMillis && status.durationMillis > 0
                    ? status.durationMillis
                    : (song.duration || 0) * 1000,
              },
            });
            if (status.didJustFinish) {
              dispatch({ type: 'SET_PLAYING', payload: false });
              dispatch({ type: 'SET_SYNC_STATUS', payload: 'idle' });
              // The track ended: the background-safe copy's job is
              // done (auto-advance below would clear the override
              // via the song change anyway; this covers the
              // end-of-list stop).
              dispatch({ type: 'SET_PATH_OVERRIDE', payload: null });
              // Solo auto-advance: a finished track used to just stop,
              // leaving the driver to reach for the phone at the end
              // of every song. In solo mode, move to the next track
              // of the list this one was picked from (no wrap-around:
              // the end of the list is the end). Connected mode is
              // owned by the sync flow and never advances locally.
              if (!partnerConnectedRef.current) {
                const list =
                  skipContextRef.current.length > 0
                    ? skipContextRef.current
                    : resultsRef.current;
                const idx = list.findIndex((t) => t.id === song.id);
                const next = idx >= 0 ? list[idx + 1] : undefined;
                if (next) {
                  setTimeout(() => {
                    void handleSelectSongRef.current?.(next);
                  }, 400);
                }
              }
            } else if (typeof status.playing === 'boolean' && unifiedTrack.youtubeVideoId) {
              dispatch({ type: 'SET_PLAYING', payload: status.playing });
            }
          }
        };

        // If connected to a partner: prepare track first and broadcast invite.
        // The authoritative 3-way handshake (music_invite -> music_ready -> music_start_at) starts both devices simultaneously!
        if (partner?.isConnected) {
          // 10s prepare budget in the connected flow (the provider
          // default is 25s — most of the recorded "stuck syncing" wait).
          const prepared = await audioService.prepareTrack(unifiedTrack, onStatusUpdate, 10000);
          if (gen !== selectionGenerationRef.current) return;

          if (prepared) {
            dispatch({ type: 'SET_CURRENT_SONG', payload: unifiedTrack });
            dispatch({ type: 'SET_PLAYING', payload: false });
            dispatch({ type: 'SET_SYNC_STATUS', payload: 'syncing' });
            dispatch({ type: 'SET_TICK_AUTHORITY', payload: user?.id ?? null });

            if (channel && user) {
              const nextSeq = (eventSeq || 0) + 1;
              const eventId = `music-sel-${Date.now()}`;
              dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
              dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });

              broadcastMusicInvite(
                channel,
                { ...song, audioUrl: audioUrl || undefined, youtubeVideoId: resolvedYoutubeVideoId },
                0,
                user.displayName || 'Driver',
                user.id,
                eventId,
                nextSeq,
                0
              );

              // The spinner tracks PREPARE, not the whole handshake —
              // it used to spin for the entire invite wait (and the
              // serial chain before it), reading as "stuck loading".
              if (gen === selectionGenerationRef.current) {
                setLoadingAudioId(null);
              }

              // Solo-start escape hatch, shared by two paths so the
              // sender NEVER hangs in 'syncing': the invite timeout
              // below, and the player card's "Play now" button (via
              // startSoloFromInviteRef) for a sender who doesn't want
              // to wait at all. Guards are identical either way: same
              // selection generation, same song, still syncing, not
              // already playing (a music_ready may have landed first).
              const inviteSongId = song.id;
              const startSoloFromInvite = async (announce: boolean) => {
                if (gen !== selectionGenerationRef.current) return;
                const m = musicStateRef.current;
                if (
                  m.currentSong?.id !== inviteSongId ||
                  m.isPlaying ||
                  m.syncStatus !== 'syncing'
                ) {
                  return;
                }
                if (announce) {
                  notify({
                    id: `music-invite-timeout-${Date.now()}`,
                    type: 'music',
                    priority: 'normal',
                    title: 'Partner Didn’t Respond',
                    message: `Playing on your device — ${
                      partner?.displayName || 'your partner'
                    } can still join in from their Music tab.`,
                    duration: 5000,
                  });
                }
                const started = await audioService.playPreparedAudio(inviteSongId, 0);
                if (started) {
                  dispatch({ type: 'SET_PLAYING', payload: true });
                  dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
                } else {
                  dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
                }
              };
              startSoloFromInviteRef.current = () => {
                void startSoloFromInvite(false);
              };

              // Invite timeout: if the partner dismisses or misses the
              // invite, no music_ready ever arrives — previously this
              // device sat in 'syncing' forever with a prepared track
              // that never played. After 8s, fall back to playing solo;
              // the partner can still join late from their Music tab.
              setTimeout(() => {
                void startSoloFromInvite(true);
              }, 8000);
            }
          } else {
            dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
            if (gen === selectionGenerationRef.current) {
              setLoadingAudioId(null);
            }
            notify({
              id: `music-prep-err-${Date.now()}`,
              type: 'music',
              priority: 'normal',
              title: 'Couldn’t Play That Track',
              message: 'Preparing the stream failed. Check your connection and try another song.',
              duration: 4000,
            });
          }
        } else {
          // Solo driving: start local playback immediately. For Audius,
          // use the play-early path — play() is commanded as soon as
          // the native player exists instead of after the JS readiness
          // gate (readiness is confirmed in the background and failures
          // still surface via onStatusUpdate).
          //
          // Hard 12s deadline: the chain underneath is bounded step by
          // step, but the UI must NEVER sit in silent 'syncing' again
          // — if the deadline passes, settle the UI as an error with a
          // toast. If the player does start later, its status events
          // (gated by track generation, not this one) still land and
          // flip the card to playing on their own.
          const playPromise = audioService.playTrack(
            unifiedTrack,
            0,
            onStatusUpdate,
            unifiedTrack.source === 'audius' ? { immediate: true } : undefined
          );
          const outcome = await Promise.race([
            playPromise.then((ok) => ({ settled: true as const, ok })),
            new Promise<{ settled: false }>((resolve) =>
              setTimeout(() => resolve({ settled: false }), 12000)
            ),
          ]);
          if (!outcome.settled) {
            if (gen === selectionGenerationRef.current) {
              setLoadingAudioId(null);
              dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
              notify({
                id: `music-start-timeout-${Date.now()}`,
                type: 'music',
                priority: 'normal',
                title: 'Taking Too Long to Start',
                message:
                  unifiedTrack.source === 'youtube'
                    ? 'The video did not start in time. Check your connection and tap the track again.'
                    : 'That track did not start in time. Check your connection and try again.',
                duration: 4500,
              });
            }
            return;
          }
          const success = outcome.ok;
          if (gen === selectionGenerationRef.current) {
            setLoadingAudioId(null);
          }

          if (gen !== selectionGenerationRef.current) return;

          if (success) {
            dispatch({ type: 'SET_PLAYING', payload: true });
            dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
            dispatch({ type: 'SET_TICK_AUTHORITY', payload: user?.id ?? null });
          } else {
            dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
            // A failed start must SAY something: this branch used to
            // stop at red dots, and device testing read that as "no
            // explanation" — the 12s-deadline toast only fires when
            // the promise never settles at all.
            notify({
              id: `music-start-failed-${Date.now()}`,
              type: 'music',
              priority: 'normal',
              title: 'Couldn’t Start That Track',
              message:
                unifiedTrack.source === 'youtube'
                  ? 'The video did not start. Check your connection and tap it again.'
                  : 'That track did not start. Check your connection and try again.',
              duration: 4000,
            });
          }
        }
      } catch (err) {
        console.warn('[music] track load error:', err);
        dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
      } finally {
        // Clear THIS song's spinner regardless of generation: the old
        // generation gate meant one interleaved tap (play/pause, a
        // row re-tap) orphaned the spinner and the syncing state
        // forever, with no code path left that would ever settle them.
        setLoadingAudioId((cur) => (cur === song.id ? null : cur));
      }
    },
    [channel, user, session?.id, eventSeq, partner?.isConnected, dispatch]
  );
  handleSelectSongRef.current = handleSelectSong;

  // Play / Pause Toggle
  const handlePlayPause = useCallback(async () => {
    if (!currentSong) return;

    try {
      if (isPlaying) {
        // A pause must also cancel this device's own pending scheduled
        // resume — the pause branch used to leave the 600ms resume timer
        // armed (and the generation untouched), so play-then-pause
        // within 600ms resumed itself.
        ++selectionGenerationRef.current;
        if (localResumeTimerRef.current) {
          clearTimeout(localResumeTimerRef.current);
          localResumeTimerRef.current = null;
        }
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
            session?.id,
            getClockOffsetMs()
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

        const pos = await audioService.getPosition();
        const nextSeq = (eventSeq || 0) + 1;

        if (channel && user && partner?.isConnected) {
          // Scheduled resume: name a shared server instant 600ms ahead and
          // resume locally at that same instant. Previously this device
          // resumed immediately and the partner resumed whenever the
          // broadcast landed — that gap was the audible resume skew.
          const eventId = `music-res-${Date.now()}`;
          const clockOffset = getClockOffsetMs();
          const startAtServerMs = Date.now() + clockOffset + 600;
          dispatch({ type: 'SET_TICK_AUTHORITY', payload: tickAuthorityUserId || (user?.id ?? null) });
          dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });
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
            session?.id,
            clockOffset,
            startAtServerMs
          );
          if (localResumeTimerRef.current) {
            clearTimeout(localResumeTimerRef.current);
          }
          localResumeTimerRef.current = setTimeout(async () => {
            localResumeTimerRef.current = null;
            if (gen !== selectionGenerationRef.current) return;
            const resumed = await audioService.resumeAudio();
            if (!resumed) {
              await handleSelectSong(songToPlay);
              return;
            }
            dispatch({ type: 'SET_PLAYING', payload: true });
          }, 600);
        } else {
          const resumed = await audioService.resumeAudio();
          if (gen !== selectionGenerationRef.current) return;

          if (!resumed) {
            await handleSelectSong(songToPlay);
            return;
          }

          dispatch({ type: 'SET_PLAYING', payload: true });
          dispatch({ type: 'SET_TICK_AUTHORITY', payload: tickAuthorityUserId || (user?.id ?? null) });
          dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });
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
              session?.id,
              getClockOffsetMs()
            );
          }
        }
      }
    } catch (err) {
      console.warn('[music] toggle play/pause error:', err);
    }
  }, [currentSong, isPlaying, channel, user, activeEventId, tickAuthorityUserId, eventSeq, session?.id, dispatch, handleSelectSong, partner?.isConnected]);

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

  // Skip to Previous / Next track — cycles the list the current song was
  // picked from (search results / trending at selection time), falling
  // back to the currently visible list.
  const handleSkipTrack = useCallback(
    (direction: -1 | 1) => {
      const list =
        skipContextRef.current.length > 0 ? skipContextRef.current : results;
      if (!list || list.length === 0) return;
      const idx = currentSong ? list.findIndex((item) => item.id === currentSong.id) : -1;
      const nextIdx =
        idx === -1
          ? 0
          : (idx + direction + list.length) % list.length;
      const target = list[nextIdx];
      if (target) {
        handleSelectSong(target);
      }
    },
    [results, currentSong, handleSelectSong]
  );

  // Drive-notification transport: while this tab is mounted, the
  // persistent drive notification's Previous / Play-Pause / Next
  // actions run THESE handlers — the exact functions the on-screen
  // buttons call — so a shade/lock-screen tap can never diverge from
  // in-app transport behaviour (sync broadcasts included). The tab
  // lazy-mounts on first visit and then stays mounted for the whole
  // drive, and playback can only start from here, so the handlers are
  // registered before any song exists; the service no-ops safely if
  // they are ever absent.
  useEffect(() => {
    registerDriveTransportHandlers({
      togglePlayPause: () => {
        void handlePlayPause();
      },
      next: () => handleSkipTrack(1),
      previous: () => handleSkipTrack(-1),
    });
    return () => registerDriveTransportHandlers(null);
  }, [handlePlayPause, handleSkipTrack]);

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
  const artworkUrl = getTrackArtwork(currentSong);
  const artworkSource = useMemo(() => (artworkUrl ? { uri: artworkUrl } : null), [artworkUrl]);

  const isCurrentSourceActive = Boolean(currentSong && selectedSource === currentSong.source);
  const isYouTubeEngine = Boolean(
    currentSong && (currentSong.source === 'youtube' || currentSong.youtubeVideoId)
  );
  const showVideoCanvas = Boolean(isCurrentSourceActive && isYouTubeEngine && ytPlayerMode === 'video');

  // Rendered as JSX element (not a changing function constructor) so FlatList reconciles
  // header views in place without unmounting images/WebView/touchables every 500ms tick.
  const listHeaderElement = (
      <View style={styles.listHeaderContainer}>
        {/* ── Late-join card: a partner invite that outlives its 9s
            notification. Rendered while music.pendingInvite is parked
            in AppContext; JOIN runs the same accept handshake the
            notification's SYNC button would have. ── */}
        {music.pendingInvite && (
          <View style={[styles.joinInviteCard, { backgroundColor: colors.cobalt }]}>
            <View style={{ flex: 1, marginRight: 10 }}>
              <Text style={styles.joinInviteTitle} numberOfLines={1}>
                {music.pendingInvite.partnerName} is playing
              </Text>
              <Text style={styles.joinInviteSong} numberOfLines={1}>
                {cleanHtmlEntities(music.pendingInvite.songTitle)}
                {music.pendingInvite.songArtist
                  ? ` · ${cleanHtmlEntities(music.pendingInvite.songArtist)}`
                  : ''}
              </Text>
            </View>
            <TouchableOpacity
              onPress={() => acceptPendingMusicInvite()}
              style={styles.joinInviteBtn}
              activeOpacity={0.85}
              accessibilityRole="button"
              accessibilityLabel={`Join ${music.pendingInvite.partnerName}'s song`}
            >
              <Text style={styles.joinInviteBtnText}>JOIN</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => dismissPendingMusicInvite()}
              style={styles.joinInviteDismiss}
              hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
              accessibilityRole="button"
              accessibilityLabel="Dismiss music invite"
            >
              <AppIcon name="close" size={15} color="#FFFFFF" />
            </TouchableOpacity>
          </View>
        )}

        {/* ── Unified Persistent Now Playing Stage (Never unmounts WebView across tabs or Audio/Video modes) ── */}
        {currentSong && (
          <View style={styles.playerWrapper}>
            <LinearGradient
              colors={isDark ? ['#0A122A', '#111E3D', '#1B2E5C'] : ['#183B7E', '#204FB5', '#2B66E2']}
              start={{ x: 0, y: 0 }}
              end={{ x: 1, y: 1 }}
              style={isCurrentSourceActive ? styles.playerCard : styles.miniNowPlayingGradient}
            >
              {/* 1. Compact Bar when browsing a different provider tab */}
              {!isCurrentSourceActive && (
                <TouchableOpacity
                  onPress={() => {
                    if (currentSong?.source) {
                      setSelectedSource(currentSong.source);
                    }
                  }}
                  style={styles.miniNowPlayingRow}
                  activeOpacity={0.85}
                >
                  <View style={styles.miniBarLeft}>
                    {artworkSource ? (
                      <Image
                        source={artworkSource}
                        style={styles.miniBarArtwork as ImageStyle}
                        contentFit="cover"
                        cachePolicy="memory-disk"
                      />
                    ) : (
                      <View style={[styles.liveDot, { backgroundColor: isPlaying ? '#10B981' : '#60A5FA' }]} />
                    )}
                    <View style={{ flex: 1, marginRight: 8 }}>
                      <Text style={styles.miniBarTitleLight} numberOfLines={1}>
                        {cleanHtmlEntities(currentSong.title)}
                      </Text>
                      <Text style={styles.miniBarSubtitleLight} numberOfLines={1}>
                        {isPlaying ? 'Playing on' : 'Paused on'}{' '}
                        {currentSong.source === 'youtube'
                          ? 'YouTube Music'
                          : currentSong.source === 'spotify'
                          ? 'Spotify'
                          : 'Audius'}{' '}
                        · Tap to open
                      </Text>
                    </View>
                  </View>
                  <TouchableOpacity
                    onPress={handlePlayPause}
                    style={styles.miniPlayBtnGlass}
                    activeOpacity={0.8}
                    accessibilityRole="button"
                    accessibilityLabel={isPlaying ? 'Pause' : 'Play'}
                  >
                    <AppIcon name={isPlaying ? 'pause' : 'play'} size={16} color="#0A122A" />
                  </TouchableOpacity>
                </TouchableOpacity>
              )}

              {/* 2. Expanded Hero Header Bar (Visible when active tab owns playback) */}
              {isCurrentSourceActive && (
                <View style={styles.syncRow}>
                  <View style={styles.syncBadgeContainer}>
                    <View
                      style={[
                        styles.liveDot,
                        {
                          backgroundColor:
                            syncStatus === 'error'
                              ? '#EF4444'
                              : partner?.isConnected
                              ? '#10B981'
                              : '#60A5FA',
                        },
                      ]}
                    />
                    <Text style={styles.syncBadgeText}>
                      {previewOverrides?.previewPartnerName || partner?.isConnected
                        ? syncStatus === 'synced'
                          ? `In sync with ${effectivePartnerName}`
                          : syncStatus === 'syncing'
                          ? `Syncing with ${effectivePartnerName}...`
                          : 'Degraded sync'
                        : 'Solo Session'}
                    </Text>
                  </View>

                  {isYouTubeEngine ? (
                    <TouchableOpacity
                      onPress={() => setYtPlayerMode((prev) => (prev === 'video' ? 'audio' : 'video'))}
                      style={styles.modeSwitchPill}
                      activeOpacity={0.8}
                      accessibilityRole="button"
                      accessibilityLabel={
                        ytPlayerMode === 'video' ? 'Switch to Audio Flow' : 'Switch to Canvas Video'
                      }
                    >
                      <AppIcon
                        name={ytPlayerMode === 'video' ? 'music' : 'video'}
                        size={13}
                        color="#FFFFFF"
                        style={{ marginRight: 6 }}
                      />
                      <Text style={styles.modeSwitchText}>
                        {ytPlayerMode === 'video' ? 'Audio Flow' : 'Canvas Video'}
                      </Text>
                    </TouchableOpacity>
                  ) : (
                    <View style={styles.providerBadgePill}>
                      <Text style={styles.providerBadgeText}>
                        {currentSong.source === 'spotify' ? 'Spotify' : 'Audius'}
                      </Text>
                    </View>
                  )}
                </View>
              )}

              {/* 2b. Play-now escape hatch: while an invite is still
                  unanswered the sender can start solo immediately
                  instead of waiting out the invite timeout. The
                  partner's invite stays open — they can still join
                  late from their own Music tab. */}
              {isCurrentSourceActive &&
                !previewOverrides &&
                syncStatus === 'syncing' &&
                currentSong &&
                !isPlaying && (
                  <TouchableOpacity
                    onPress={() => startSoloFromInviteRef.current?.()}
                    style={styles.playNowBtn}
                    activeOpacity={0.85}
                    accessibilityRole="button"
                    accessibilityLabel="Play now without waiting for your partner"
                  >
                    <AppIcon name="play" size={13} color="#0A122A" />
                    <Text style={styles.playNowBtnText}>Play now</Text>
                  </TouchableOpacity>
                )}

              {/* 3. Persistent YouTube Host Stage (Always mounted at full dimensions for WebView stability) */}
              {isYouTubeEngine && !previewOverrides && (
                <View
                  // The video is a canvas, never a control surface: taps
                  // inside the player page toggle the iframe internally
                  // and desync it from the app (the "tap the video works
                  // but the button doesn't" trap). The app transport is
                  // the only control, in BOTH modes.
                  pointerEvents="none"
                  style={
                    showVideoCanvas ? styles.videoStageContainer : styles.backgroundHostWrap
                  }
                >
                  {showVideoCanvas && artworkSource && (
                    <Image
                      source={artworkSource}
                      style={styles.videoUnderlayArt as ImageStyle}
                      contentFit="cover"
                      cachePolicy="memory-disk"
                    />
                  )}
                  <YouTubePlayerHost collapsed={!showVideoCanvas} />
                </View>
              )}

              {/* 4. Audio Flow Visualizer Stage (Default for YouTube, Spotify, and Audius) */}
              {isCurrentSourceActive && (!isYouTubeEngine || ytPlayerMode === 'audio') && (
                <View style={styles.audioStageContainer}>
                  <View style={styles.artworkDiscContainer}>
                    <View
                      style={[
                        styles.artworkGlowAura,
                        isPlaying && styles.artworkGlowActive,
                      ]}
                    />
                    <View style={styles.artworkFrame}>
                      {artworkSource ? (
                        <Image
                          source={artworkSource}
                          style={styles.artworkImage as ImageStyle}
                          contentFit="cover"
                          cachePolicy="memory-disk"
                          priority="high"
                          transition={200}
                        />
                      ) : (
                        <View style={styles.artworkFallback}>
                          <AppIcon name="music" size={36} color="rgba(255, 255, 255, 0.7)" />
                        </View>
                      )}
                    </View>
                  </View>

                  <WaveformSyncVisual
                    isPlaying={isPlaying}
                    syncStatus={syncStatus === 'idle' ? undefined : syncStatus}
                    color="#FFFFFF"
                  />
                  {showStallHint && currentSong?.source === 'youtube' && (
                    <Text style={styles.stallHintText}>
                      Still starting — the player says “{youtubeProvider.getPlayerState()}”. If it
                      stays stuck, tap pause, then play.
                    </Text>
                  )}
                </View>
              )}

              {/* 5. Track Details & Tactile Controls Cluster */}
              {isCurrentSourceActive && (
                <>
                  <View style={styles.trackDetailsRow}>
                    <View style={styles.titleArtistBox}>
                      <Text style={styles.heroTrackTitle} numberOfLines={1}>
                        {cleanHtmlEntities(currentSong.title)}
                      </Text>
                      <Text style={styles.addedByText} numberOfLines={1}>
                        {currentSong.artist ? `${cleanHtmlEntities(currentSong.artist)} · ` : ''}
                        Added by{' '}
                        {previewOverrides?.previewPartnerName || partner?.isConnected
                          ? effectivePartnerName
                          : 'You'}
                      </Text>
                    </View>

                    <View style={styles.heroControlsCluster}>
                      <TouchableOpacity
                        onPress={() => handleSkipTrack(-1)}
                        style={styles.heroSkipBtn}
                        activeOpacity={0.75}
                        disabled={results.length === 0}
                        accessibilityRole="button"
                        accessibilityLabel="Previous track"
                      >
                        <AppIcon name="previous" size={18} color="#FFFFFF" />
                      </TouchableOpacity>

                      <TouchableOpacity
                        onPress={handlePlayPause}
                        style={styles.heroPlayButton}
                        activeOpacity={0.85}
                        accessibilityRole="button"
                        accessibilityLabel={isPlaying ? 'Pause' : 'Play'}
                      >
                        <AppIcon
                          name={isPlaying ? 'pause' : 'play'}
                          size={24}
                          color={isDark ? '#0A122A' : '#1D4ED8'}
                        />
                      </TouchableOpacity>

                      <TouchableOpacity
                        onPress={() => handleSkipTrack(1)}
                        style={styles.heroSkipBtn}
                        activeOpacity={0.75}
                        disabled={results.length === 0}
                        accessibilityRole="button"
                        accessibilityLabel="Next track"
                      >
                        <AppIcon name="next" size={18} color="#FFFFFF" />
                      </TouchableOpacity>
                    </View>
                  </View>

                  {/* 5b. Background-safe copy line (PR #23): shown
                      only while a backgrounding migration has the
                      playing instance on a safe provider. The pick
                      above is unchanged — this one subtle line is the
                      entire visual difference. */}
                  {music.pathOverride &&
                    music.pathOverride.songId === currentSong.id &&
                    !previewOverrides && (
                      <Text style={styles.pathOverrideText}>
                        Background-safe version · {music.pathOverride.label}
                      </Text>
                    )}

                  {/* 6. Zero-Jitter Scrub Slider */}
                  <MusicScrubber
                    positionMs={positionMs}
                    isPlaying={isPlaying}
                    durationMs={
                      durationMs > 0
                        ? durationMs
                        : currentSong?.duration
                        ? currentSong.duration * 1000
                        : 0
                    }
                    onSeekComplete={handleSeekComplete}
                    disabled={durationMs === 0 && (!currentSong?.duration || currentSong.duration === 0)}
                  />
                </>
              )}
            </LinearGradient>
          </View>
        )}

        {/* ── Spotify Connect / Account Status Card (Always accessible on Spotify tab) ── */}
        {selectedSource === 'spotify' && (
          spotifyLinked ? (
            <View
              style={[
                styles.spotifyConnectCard,
                {
                  backgroundColor: isDark ? colors.surface : colors.surface,
                  borderColor: colors.line,
                },
              ]}
            >
              <View style={styles.spotifyLogoBadge}>
                <AppIcon name="music" size={22} color="#1DB954" />
              </View>
              <View style={{ flex: 1, marginLeft: 12 }}>
                <Text style={[styles.spotifyConnectTitle, { color: colors.onBackground }]} numberOfLines={1}>
                  {spotifyAccount?.displayName
                    ? `Spotify · ${spotifyAccount.displayName}`
                    : 'Spotify Connected'}
                </Text>
                <Text style={[styles.spotifyConnectSubtitle, { color: colors.onSurfaceVariant }]} numberOfLines={1}>
                  {spotifyNeedsReconnect
                    ? 'Reconnect to show your top tracks here'
                    : spotifyAccount?.product === 'premium'
                      ? 'Premium linked · Spotify Connect or in-app stream'
                      : spotifyAccount?.product === 'free' || spotifyAccount?.product === 'open'
                        ? 'Account linked · Streams in-app across both cars'
                        : spotifyAccount?.product
                          ? `Account linked · ${spotifyAccount.product} plan`
                          : spotifyAccount?.displayName
                            ? // Profile loaded (the name above came from
                              // it) but Spotify strips the product field
                              // from /me for Development Mode apps — the
                              // plan is hidden, not unavailable.
                              'Account linked · Plan hidden by Spotify in Development Mode'
                            : 'Account linked · Plan unknown — Spotify profile unavailable'}
                </Text>
              </View>
              {spotifyNeedsReconnect ? (
                <TouchableOpacity
                  onPress={handleConnectSpotify}
                  style={[styles.spotifyConnectPill, { backgroundColor: '#1DB954' }]}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="Reconnect Spotify account"
                >
                  <Text style={[styles.spotifyConnectPillText, { color: '#FFFFFF' }]}>Reconnect</Text>
                </TouchableOpacity>
              ) : (
              <TouchableOpacity
                onPress={handleDisconnectSpotify}
                style={[styles.spotifyConnectPill, { backgroundColor: isDark ? 'rgba(255,255,255,0.12)' : 'rgba(10,18,48,0.08)' }]}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel="Disconnect Spotify account"
              >
                <Text style={[styles.spotifyConnectPillText, { color: colors.onBackground }]}>Disconnect</Text>
              </TouchableOpacity>
              )}
            </View>
          ) : (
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
                  Link your account for Spotify library search & sync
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
          )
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

        {/* ── Spotify refusal box: Spotify's own words + the build's
            client fingerprint + the connected identity, so the cause
            is checkable against the dashboard in one glance. Not a
            tap target: reconnecting cannot change this answer. ── */}
        {selectedSource === 'spotify' && spotifyForbidden && (
          <View
            style={[
              styles.errorBanner,
              {
                backgroundColor: isDark ? 'rgba(239, 68, 68, 0.12)' : 'rgba(239, 68, 68, 0.08)',
                borderColor: colors.error,
              },
            ]}
          >
            <Text style={[styles.errorText, { color: colors.error }]}>
              Spotify said: “{spotifyForbidden}” (403)
            </Text>
            <Text style={[styles.forbiddenMeta, { color: colors.onSurfaceVariant }]}>
              This build talks to Spotify app {getSpotifyClientIdHint()}
              {spotifyAccount?.userEmail
                ? ` · Connected as ${spotifyAccount.userEmail}`
                : spotifyAccount?.displayName
                  ? ` · Connected as ${spotifyAccount.displayName}`
                  : ' · Spotify also refused the profile call, so the connected account can’t be shown'}
              {spotifyForbidden.toLowerCase().includes('owner of the app')
                ? '. This refusal is about the app’s OWNER, not your account: Spotify requires the account that owns this app in the developer dashboard to have active Premium (changes can take a few hours to register). Adding users under Users and Access does not affect it.'
                : '. The account must be allowed on that exact app under Users and Access in the Spotify developer dashboard.'}
            </Text>
          </View>
        )}

        {/* ── Search / Connection Error Banner — shown for ALL sources
            (Audius/YouTube errors used to be set into state and never
            rendered, so failures looked like empty results). Spotify
            errors keep their tap-to-connect behaviour. ── */}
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
              ? 'YOUR TOP TRACKS ON SPOTIFY'
              : 'TRENDING ON AUDIUS'}
          </Text>
        </View>
      </View>
  );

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
          onBlur={() => setIsSearchFocused(false)}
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
        ListHeaderComponent={listHeaderElement}
        contentContainerStyle={[styles.resultsListContent, { paddingBottom: 160 }]}
        scrollIndicatorInsets={{ bottom: 120 }}
        style={styles.resultsArea}
        initialNumToRender={8}
        maxToRenderPerBatch={10}
        windowSize={5}
        getItemLayout={(data, index) => ({
          // Must equal the real row height: SONG_ROW_HEIGHT (68) + marginBottom (8).
          // It previously declared 72, so scroll offsets drifted ~4px per row.
          length: SONG_ROW_HEIGHT + 8,
          offset: (SONG_ROW_HEIGHT + 8) * index,
          index,
        })}
        removeClippedSubviews={Platform.OS === 'android'}
        renderItem={({ item }) => (
          <SongRow
            song={item}
            isPlaying={isPlaying && currentSong?.id === item.id}
            isLoading={loadingAudioId === item.id}
            onPress={handleSelectSong}
          />
        )}
        ListEmptyComponent={
          searching ? (
            <View style={styles.skeletonBox}>
              {[0, 1, 2, 3, 4].map((i) => (
                <View key={i} style={styles.skeletonRow}>
                  <View
                    style={[
                      styles.skeletonArt,
                      { backgroundColor: isDark ? 'rgba(255,255,255,0.08)' : 'rgba(10,18,48,0.07)' },
                    ]}
                  />
                  <View style={{ flex: 1 }}>
                    <View
                      style={[
                        styles.skeletonBar,
                        {
                          width: '62%',
                          backgroundColor: isDark ? 'rgba(255,255,255,0.10)' : 'rgba(10,18,48,0.09)',
                        },
                      ]}
                    />
                    <View
                      style={[
                        styles.skeletonBar,
                        {
                          width: '38%',
                          marginTop: 7,
                          backgroundColor: isDark ? 'rgba(255,255,255,0.06)' : 'rgba(10,18,48,0.05)',
                        },
                      ]}
                    />
                  </View>
                </View>
              ))}
              <Text
                style={[styles.emptyText, { color: colors.onSurfaceVariant, textAlign: 'center' }]}
              >
                Loading tracks…
              </Text>
            </View>
          ) : query.length >= 2 ? (
            <View style={styles.emptyBox}>
              <Text style={[styles.emptyText, { color: colors.onSurfaceVariant }]}>
                No tracks found for "{query}". Try another title or artist.
              </Text>
            </View>
          ) : emptyNote ? (
            <View style={styles.emptyBox}>
              <Text style={[styles.emptyText, { color: colors.onSurfaceVariant }]}>
                {emptyNote}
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
        onResetFree={() => {
          setIsPro(false);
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
  ytTransparentEnvironment: {
    borderRadius: 16,
    padding: 0,
    backgroundColor: 'transparent',
    overflow: 'hidden',
    borderWidth: 0,
    elevation: 0,
    shadowOpacity: 0,
    marginBottom: Spacing.md,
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
    shadowColor: '#0A122A',
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.35,
    shadowRadius: 24,
    elevation: 8,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
  },
  syncRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  syncBadgeContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: BorderRadius.pill,
  },
  liveDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
    backgroundColor: '#5CE0A8',
    marginRight: 7,
  },
  syncBadgeText: {
    color: '#EEF2FF',
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  modeSwitchPill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.15)',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: BorderRadius.pill,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.22)',
  },
  modeSwitchText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: -0.1,
  },
  providerBadgePill: {
    backgroundColor: 'rgba(255, 255, 255, 0.1)',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: BorderRadius.pill,
  },
  providerBadgeText: {
    color: 'rgba(255, 255, 255, 0.85)',
    fontSize: 11,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  audioStageContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 6,
  },
  artworkDiscContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
    marginBottom: 6,
  },
  artworkGlowAura: {
    position: 'absolute',
    width: 140,
    height: 140,
    borderRadius: 70,
    backgroundColor: 'rgba(59, 130, 246, 0.16)',
  },
  artworkGlowActive: {
    backgroundColor: 'rgba(99, 102, 241, 0.3)',
  },
  artworkFrame: {
    width: 120,
    height: 120,
    borderRadius: 22,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.2)',
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 8 },
    shadowOpacity: 0.35,
    shadowRadius: 16,
    elevation: 6,
    backgroundColor: 'rgba(255, 255, 255, 0.06)',
  },
  artworkImage: {
    width: '100%',
    height: '100%',
  },
  artworkFallback: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
  },
  videoStageContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 20,
    overflow: 'hidden',
    marginVertical: 4,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.14)',
    backgroundColor: '#0A122A',
    position: 'relative',
  },
  videoUnderlayArt: {
    ...StyleSheet.absoluteFillObject,
    opacity: 0.35,
  },
  heroControlsCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  heroSkipBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(255, 255, 255, 0.12)',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
  },
  miniNowPlayingGradient: {
    borderRadius: BorderRadius.tile,
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
  },
  miniNowPlayingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  miniBarArtwork: {
    width: 38,
    height: 38,
    borderRadius: 10,
    marginRight: 10,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.2)',
  },
  miniBarTitleLight: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  miniBarSubtitleLight: {
    color: 'rgba(255, 255, 255, 0.72)',
    fontSize: 12,
    fontWeight: '500',
    marginTop: 1,
  },
  miniPlayBtnGlass: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 8,
  },
  miniNowPlayingBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderRadius: BorderRadius.sheet,
    borderWidth: 1,
    marginBottom: Spacing.md,
  },
  miniBarLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
  },
  miniBarTitle: {
    fontSize: 14,
    fontWeight: '700',
    letterSpacing: -0.2,
  },
  miniBarSubtitle: {
    fontSize: 12,
    fontWeight: '500',
    marginTop: 1,
  },
  miniPlayBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 8,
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
  pathOverrideText: {
    color: 'rgba(255, 255, 255, 0.55)',
    fontSize: 11,
    fontWeight: '500',
    marginTop: 8,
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
  forbiddenMeta: {
    fontSize: 12,
    lineHeight: 17,
    marginTop: 5,
  },
  stallHintText: {
    color: 'rgba(255, 255, 255, 0.78)',
    fontSize: 12,
    lineHeight: 16,
    marginTop: 6,
    textAlign: 'center',
    paddingHorizontal: 12,
  },
  skeletonBox: {
    paddingTop: 6,
    gap: 8,
  },
  skeletonRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 8,
    paddingHorizontal: 4,
  },
  skeletonArt: {
    width: 46,
    height: 46,
    borderRadius: 10,
  },
  skeletonBar: {
    height: 11,
    borderRadius: 6,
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
  joinInviteCard: {
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 18,
    paddingHorizontal: 16,
    paddingVertical: 13,
    marginBottom: 12,
  },
  joinInviteTitle: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '800',
  },
  joinInviteSong: {
    color: 'rgba(255, 255, 255, 0.82)',
    fontSize: 12,
    fontWeight: '600',
    marginTop: 2,
  },
  joinInviteBtn: {
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  joinInviteBtnText: {
    color: '#0A122A',
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: 0.4,
  },
  joinInviteDismiss: {
    marginLeft: 10,
    padding: 2,
  },
  playNowBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    paddingHorizontal: 14,
    paddingVertical: 7,
    marginTop: 10,
  },
  playNowBtnText: {
    color: '#0A122A',
    fontSize: 12.5,
    fontWeight: '800',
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
    top: 0,
    left: 0,
    opacity: 0,
    zIndex: -1,
  },
});
