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
  Linking,
  LayoutChangeEvent,
} from 'react-native';
import { Image, ImageStyle } from 'expo-image';
import MusicScrubber from './MusicScrubber';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { LinearGradient } from 'expo-linear-gradient';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { useNotification } from '../context/NotificationContext';
import {
  useAppSelector,
  useAppDispatch,
  useChannel,
  broadcastMusicInvite,
  broadcastMusicResume,
  broadcastMusicPause,
  broadcastMusicSeek,
  getClockOffsetMs,
  mintMusicSeq,
  getClockQuality,
  acceptPendingMusicInvite,
  dismissPendingMusicInvite,
  ALWAYS_ALLOW_MUSIC_KEY,
  MUTED_MUSIC_SENDERS_KEY,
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
import {
  attemptBudgetMs,
  shouldPrewarmYouTube,
  ytPrepareBudgetMs,
} from '../services/music/youtubeTimeouts';
import { isValidYouTubeVideoId } from '../services/music/validation';
import { playbackPathKind, resumeMarginMs, startLeadMs } from '../services/music/syncTiming';
import {
  handshakePending,
  toggleMutedSender,
} from '../services/music/groupSync';
import { participantFreshness } from '../utils/participants';
import {
  addedByLabel,
  dedupePool,
  initialPage,
  musicSyncLabel,
  nextShufflePage,
  nowPlayingScrollOffset,
  songPoolKey,
} from '../services/music/musicListUx';
import ProPaywallModal from './ProPaywallModal';
import { musicSliceEqual } from '../utils/selectorStore';
import { useTapGuard } from '../hooks/useTapGuard';
import { newEventId } from '../utils/eventId';
import { useRenderCounter } from '../utils/renderCounter';
import AppIcon from './AppIcon';
import { hasProAccess, subscribeProChanges } from '../services/purchaseService';
import {
  fetchAudiusTrending,
  fetchAudiusTrendingResult,
  fetchYouTubeTrending,
  fetchYouTubeTrendingResult,
  fetchSpotifyTopTracks,
  musicBackendGet,
  searchAudiusDirect,
} from '../services/music/defaultTracks';
import { resolveCrossMatch } from '../services/music/crossMatch';
import { autoAdvanceTarget, skipTarget } from '../services/music/musicQueue';
import {
  audiusFallbackSongs,
  cleanHtmlEntities,
  itunesFallbackSongs,
  youtubeFallbackSongs,
} from '../services/music/searchFallback';
import {
  MusicServiceError,
  fetchWithTimeoutRetry,
  musicErrorMessage,
} from '../services/music/musicNet';
import type { PlaybackErrorInfo } from '../services/music/spotifyConnect';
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

// In-memory query cache for instant search results. TTL'd and
// empty results are never cached (PR #35): an empty answer during a
// network hiccup used to pin "no results" for that query all session.
const searchCache = new Map<string, { data: Song[]; atMs: number }>();
const MAX_SEARCH_CACHE = 120;
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;

// In-memory cache for top trending hits partitioned by source with 10-min TTL
interface CacheEntry {
  data: Song[];
  timestamp: number;
}
const topHitsCache = new Map<MusicSource, CacheEntry>();
const TOP_HITS_TTL_MS = 10 * 60 * 1000; // 10 minutes

// PR #37 shuffle pools: fetch a large pool ONCE (YouTube charges per
// call, not per result — 40 results cost the same quota as 15), show
// one page, and shuffle locally from the pool. Shuffle taps never
// fetch, so they cannot burn quota or stall on a weak network.
const POOL_MAX = 50;
const VISIBLE_PAGE_SIZE = 10;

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
  // Warm Spotify Connect (token + device list) alongside the charts
  // so a later top-track tap skips discovery latency (PR #35).
  void audioService.warmSpotifyConnect().catch(() => {});
  try {
    const [audius, youtube] = await Promise.all([
      fetchAudiusTrending().catch(() => [] as Song[]),
      fetchYouTubeTrending().catch(() => [] as Song[]),
    ]);
    if (audius && audius.length > 0) {
      const list = dedupePool(audius).slice(0, POOL_MAX);
      topHitsCache.set('audius', { data: list, timestamp: Date.now() });
      void persistTopHits('audius', list);
    }
    if (youtube && youtube.length > 0) {
      const list = dedupePool(youtube).slice(0, POOL_MAX);
      topHitsCache.set('youtube', { data: list, timestamp: Date.now() });
      void persistTopHits('youtube', list);
    }
  } catch {}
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

/**
 * PR #41: the ONLY MusicTab subtree subscribed to playback position.
 * Position ticks (~2x/sec) re-render this scrubber alone instead of
 * the whole tab (header JSX + FlatList). Preview overrides bypass
 * the store so visual-review fixtures stay deterministic.
 */
function LiveMusicScrubber(props: {
  isPlaying: boolean;
  fallbackDurationMs: number;
  onSeekComplete: (value: number) => void;
  previewPositionMs?: number;
  previewDurationMs?: number;
}): React.ReactElement {
  const storePositionMs = useAppSelector((state) => state.music.positionMs);
  const storeDurationMs = useAppSelector((state) => state.music.durationMs);
  const positionMs = props.previewPositionMs ?? storePositionMs;
  const durationMs =
    props.previewDurationMs ??
    (storeDurationMs > 0 ? storeDurationMs : props.fallbackDurationMs);
  return (
    <MusicScrubber
      positionMs={positionMs}
      isPlaying={props.isPlaying}
      durationMs={durationMs}
      onSeekComplete={props.onSeekComplete}
      disabled={durationMs <= 0}
    />
  );
}

function MusicTabInner({
  previewOverrides,
  // PR-6: content padding below the last row. ActiveDriveScreen
  // sizes it for dock + pinned vibe bar (musicListBottomPadding);
  // the 160 default preserves the pre-PR-6 dock-only clearance for
  // previews. A plain number, so the memoised tab only re-renders
  // if the safe-area inset itself changes.
  bottomContentPadding = 160,
}: {
  previewOverrides?: MusicTabPreviewProps;
  bottomContentPadding?: number;
} = {}): React.ReactElement {
  const { colors, isDark } = useTheme();
  useRenderCounter('MusicTab');
  // PR #41 narrow subscriptions: GPS fixes, partner fixes and
  // position ticks no longer re-render this tab. Music slice
  // equality ignores positionMs/durationMs (LiveMusicScrubber owns
  // those); partner is subscribed as primitives because the partner
  // object identity churns on every partner location fix.
  const music = useAppSelector((state) => state.music, musicSliceEqual);
  const partnerId = useAppSelector((state) => state.partner?.id ?? null);
  const partnerName = useAppSelector(
    (state) => state.partner?.displayName ?? null
  );
  const partnerConnected = useAppSelector(
    (state) => state.partner?.isConnected ?? false
  );
  const partner = useMemo(
    () =>
      partnerId
        ? { id: partnerId, displayName: partnerName ?? '', isConnected: partnerConnected }
        : null,
    [partnerId, partnerName, partnerConnected]
  );
  const user = useAppSelector((state) => state.user);
  const sessionId = useAppSelector((state) => state.session?.id ?? null);
  const session = useMemo(
    () => (sessionId ? { id: sessionId } : null),
    [sessionId]
  );
  const alwaysAllowMusic = useAppSelector((state) => state.alwaysAllowMusic);
  const mutedMusicSenderIds = useAppSelector(
    (state) => state.mutedMusicSenderIds
  );
  // Group roster (Phase 3A): other members as a stable primitive
  // key so GPS-fix roster churn does not re-render the tab; names
  // ride the same key for the per-member auto-accept list.
  const rosterOthersKey = useAppSelector((state) =>
    state.participants
      .filter((r) => r.userId !== state.user?.id)
      .map((r) => `${r.userId}:${r.displayName}`)
      .join('\n')
  );
  const rosterOthers = useMemo(
    () =>
      rosterOthersKey
        ? rosterOthersKey.split('\n').map((entry) => {
            const idx = entry.indexOf(':');
            return {
              userId: entry.slice(0, idx),
              displayName: entry.slice(idx + 1) || 'Driver',
            };
          })
        : [],
    [rosterOthersKey]
  );
  const groupConnected = rosterOthers.length > 0;
  // Names for the player badge: a member silent for 2 min is not "in sync".
  const presentNamesKey = useAppSelector((state) => {
    const others = state.participants.filter((r) => r.userId !== state.user?.id);
    if (others.length < 2) {
      return state.partner?.isConnected ? state.partner.displayName || 'Driver' : '';
    }
    const now = Date.now();
    return others
      .filter((r) => participantFreshness(r, now) !== 'offline')
      .map((r) => r.displayName || 'Driver')
      .join('\n');
  });
  const connectionQuality = useAppSelector((state) => state.connectionQuality);
  const dispatch = useAppDispatch();
  const channel = useChannel();
  const { notify } = useNotification();

  const [selectedSource, setSelectedSource] = useState<MusicSource>(previewOverrides?.initialSource ?? 'audius');
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Song[]>(previewOverrides?.previewResults ?? []);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [loadingAudioId, setLoadingAudioId] = useState<string | null>(null);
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
  // Actionable playback failure (PR #35): persistent banner with the
  // real next step (Open Spotify / Reconnect) instead of only a
  // vanishing generic toast.
  const [playbackAction, setPlaybackAction] = useState<{
    error: PlaybackErrorInfo;
    song: Song;
  } | null>(null);
  // Shown when the backend served its stale chart copy (quota or
  // upstream down) — honest, but not an error state.
  const [staleNote, setStaleNote] = useState<string | null>(null);
  const [loadNonce, setLoadNonce] = useState(0);
  const [connectingSpotify, setConnectingSpotify] = useState(false);
  const [ytPlayerMode, setYtPlayerMode] = useState<'audio' | 'video'>('audio');
  // Pre-warm target: first valid trending video, captured once when
  // the YouTube tab first loads results. The hidden host cues it
  // (play=false) so the WebView boots before the first tap.
  const [prewarmVideoId, setPrewarmVideoId] = useState<string | null>(null);
  // Progressive cold-start status ("Starting player…" → "Loading
  // video…") so a legitimate 15s cold boot never reads as a hang.
  const [startStatusText, setStartStatusText] = useState<string | null>(null);
  // PR #37: `results` is the fetched POOL; only one page is visible.
  // Shuffle draws the next page locally (no fetch, no quota).
  const [visibleResults, setVisibleResults] = useState<Song[]>(
    (previewOverrides?.previewResults ?? []).slice(0, VISIBLE_PAGE_SIZE)
  );
  const shuffleSeenRef = useRef<string[]>([]);
  const poolSignatureRef = useRef<string>('');
  const listRef = useRef<FlatList<Song> | null>(null);
  const cardLayoutRef = useRef<{ y: number; height: number } | null>(null);
  const listViewportRef = useRef<{ height: number; contentHeight: number; offset: number }>({
    height: 0,
    contentHeight: 0,
    offset: 0,
  });
  const pendingCardScrollRef = useRef<string | null>(null);
  const programmaticScrollRef = useRef(false);

  const currentSong = previewOverrides?.previewCurrentSong !== undefined ? previewOverrides.previewCurrentSong : music.currentSong;
  const isPlaying = previewOverrides?.previewIsPlaying !== undefined ? previewOverrides.previewIsPlaying : music.isPlaying;
  const syncStatus = previewOverrides?.previewSyncStatus !== undefined ? previewOverrides.previewSyncStatus : music.syncStatus;
  const connectedNames = previewOverrides?.previewPartnerName
    ? [previewOverrides.previewPartnerName]
    : presentNamesKey
      ? presentNamesKey.split('\n')
      : [];
  const addedBy = previewOverrides?.previewPartnerName
    ? `Added by ${previewOverrides.previewPartnerName}`
    : addedByLabel(currentSong?.addedByUserId, user?.id, rosterOthers);
  const { activeEventId, tickAuthorityUserId, eventSeq } = music;
  const musicStateRef = useRef(music);
  musicStateRef.current = music;

  const resultsRef = useRef<Song[]>([]);
  useEffect(() => {
    resultsRef.current = results;
  }, [results]);

  // A genuinely new pool (new source/query/load) resets to page one
  // in chart order; identity-only re-renders keep the shuffled page.
  useEffect(() => {
    const signature = results.map(songPoolKey).join('|');
    if (signature === poolSignatureRef.current) return;
    poolSignatureRef.current = signature;
    const first = initialPage(results, VISIBLE_PAGE_SIZE);
    shuffleSeenRef.current = first.seenIds;
    setVisibleResults(first.page);
  }, [results]);

  // Prefetch the visible page's thumbnails so shuffle/search paints
  // are instant (expo-image disk cache). PR #40: only on a healthy
  // link — on weak/offline, 10 thumbnail fetches compete with the
  // handshake/search traffic that actually matters and decode work
  // lands on the JS thread while the user is trying to scroll.
  useEffect(() => {
    if (connectionQuality !== 'live') return;
    for (const song of visibleResults.slice(0, 6)) {
      if (song.thumbnail) void Image.prefetch(song.thumbnail).catch(() => {});
    }
  }, [visibleResults, connectionQuality]);
  const skipContextRef = useRef<Song[]>([]);
  // Latest partner-connection truth for closures created at selection
  // time (the status callback below must not auto-advance a track the
  // connected sync flow owns, even if the partner joined mid-track).
  const othersConnectedRef = useRef(false);
  othersConnectedRef.current = !!partner?.isConnected || groupConnected;

  // ── PR #37: whole now-playing card scroll ──────────────────────
  // Measure the card (onLayout) and the viewport, then scroll the
  // minimum amount that shows the ENTIRE card. If the card has not
  // laid out yet (first selection mounts it), the request stays
  // pending and onLayout completes it. A user drag cancels any
  // in-flight programmatic scroll immediately — never fight them.
  const scrollCardIntoView = useCallback((songId: string) => {
    const card = cardLayoutRef.current;
    const view = listViewportRef.current;
    if (!card || view.height <= 0) {
      pendingCardScrollRef.current = songId;
      return;
    }
    const target = nowPlayingScrollOffset({
      // +4 = resultsListContent paddingTop above the header.
      cardY: card.y + 4,
      cardHeight: card.height,
      viewportHeight: view.height,
      contentHeight: view.contentHeight,
      currentOffset: view.offset,
    });
    pendingCardScrollRef.current = null;
    if (target === null) return;
    programmaticScrollRef.current = true;
    listRef.current?.scrollToOffset({ offset: target, animated: true });
  }, []);

  const onPlayerCardLayout = useCallback(
    (event: LayoutChangeEvent) => {
      const { y, height } = event.nativeEvent.layout;
      cardLayoutRef.current = { y, height };
      const pending = pendingCardScrollRef.current;
      if (pending) scrollCardIntoView(pending);
    },
    [scrollCardIntoView]
  );

  // Partner-initiated / auto-advance starts: when a new track becomes
  // current and is playing or syncing, bring the whole card in view.
  const lastScrolledSongRef = useRef<string | null>(null);
  useEffect(() => {
    const songId = currentSong?.id;
    if (!songId || previewOverrides) return;
    if (songId === lastScrolledSongRef.current) return;
    if (!isPlaying && syncStatus !== 'syncing') return;
    lastScrolledSongRef.current = songId;
    scrollCardIntoView(songId);
  }, [currentSong?.id, isPlaying, syncStatus, previewOverrides, scrollCardIntoView]);

  // ── PR #37: section shuffle (local, quota-free) ────────────────
  const handleShuffleSection = useCallback(() => {
    const pool = resultsRef.current;
    if (pool.length <= VISIBLE_PAGE_SIZE) return;
    const pinKey =
      currentSong && pool.some((item) => item.id === currentSong.id)
        ? songPoolKey(currentSong)
        : null;
    const next = nextShufflePage(pool, shuffleSeenRef.current, VISIBLE_PAGE_SIZE, {
      pinKey,
    });
    shuffleSeenRef.current = next.seenIds;
    // Instant swap (PR #41): page size is constant, so no layout
    // jump; the old whole-list fade ghosted during transitions.
    setVisibleResults(next.page);
  }, [currentSong]);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const searchRequestIdRef = useRef(0);
  const audioUrlCache = useRef<Record<string, string>>({});
  const selectionGenerationRef = useRef(0);
  // This song started without any answer from the others.
  const unansweredRef = useRef(false);
  // PR-4: keyed in-flight guard — double-tapping a song (or double
  // skip onto the same target) broadcasts ONE invite; picking a
  // different song is never blocked. Transport gets its own key.
  const tapGuard = useTapGuard();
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
    let active = true;
    hasProAccess().then((ok) => { if (active) setIsPro(ok); });
    const unsubPro = subscribeProChanges(() => {
      hasProAccess().then((ok) => { if (active) setIsPro(ok); });
    });
    getSpotifyAccountSummary().then((summary) => {
      if (!active) return;
      setSpotifyAccount(summary);
      setSpotifyLinked(Boolean(summary));
    });
    return () => {
      active = false;
      unsubPro();
    };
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
        setResults(dedupePool(cached.data).slice(0, POOL_MAX));
        return;
      }

      const gen = ++defaultLoadGenRef.current;
      const source = selectedSource;
      setSearching(true);
      setSearchError(null);
      setEmptyNote(null);
      setStaleNote(null);
      setSpotifyForbidden(null);

      (async () => {
        try {
          // Instant paint from the persisted list (previous drives),
          // replaced by the fresh fetch below when it lands.
          if (source === 'audius' || source === 'youtube') {
            const persisted = await readPersistedTopHits(source);
            if (persisted && gen === defaultLoadGenRef.current) {
              setResults(dedupePool(persisted).slice(0, POOL_MAX));
              setSearching(false);
            }
          }
          let songs: Song[] | null = [];
          let suppressEmptyError = false;
          let servedStale = false;
          if (source === 'audius') {
            const result = await fetchAudiusTrendingResult();
            songs = result.songs;
            servedStale = result.stale;
          } else if (source === 'youtube') {
            const result = await fetchYouTubeTrendingResult();
            songs = result.songs;
            servedStale = result.stale;
          } else {
            // Warm Connect in parallel with the top-tracks load so
            // the first tap doesn't pay device discovery (PR #35).
            void audioService.warmSpotifyConnect().catch(() => {});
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
          const list = dedupePool(songs ?? []).slice(0, POOL_MAX);
          if (source === 'youtube' && list.length > 0) {
            const firstValid = list.find((x) =>
              isValidYouTubeVideoId(x.youtubeVideoId || x.id)
            );
            if (firstValid) {
              setPrewarmVideoId((cur) => cur ?? (firstValid.youtubeVideoId || firstValid.id));
            }
          }
          if (list.length > 0) {
            topHitsCache.set(source, { data: list, timestamp: Date.now() });
            setResults(list);
            if (servedStale) {
              setStaleNote('Showing the last loaded chart — fresh trending is unavailable right now.');
            }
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
              setEmptyNote('No trending tracks right now — search to play something.');
            }
          }
        } catch (err) {
          if (gen !== defaultLoadGenRef.current) return;
          // A persisted list is already on screen: keep it and say
          // so, instead of painting a red banner over usable rows.
          if (resultsRef.current.length > 0) {
            setStaleNote('Showing the last loaded chart — couldn’t refresh trending right now. Tap to retry.');
          } else if (err instanceof MusicServiceError) {
            setSearchError(musicErrorMessage(err.code, 'Trending'));
          } else {
            setSearchError('Could not load trending right now — check your connection and tap to retry.');
          }
        } finally {
          if (gen === defaultLoadGenRef.current) {
            setSearching(false);
          }
        }
      })();
    }
  }, [selectedSource, results.length, query, spotifyLinked, loadNonce]);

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
      if (cached && cached.data.length > 0 && Date.now() - cached.atMs < SEARCH_CACHE_TTL_MS) {
        setResults(cached.data);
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
                )}&type=track&limit=50&market=IN`;
                let res = await fetchWithTimeoutRetry(
                  searchUrl,
                  { headers: { Authorization: `Bearer ${token}` } },
                  { timeoutMs: 6000, retries: 1, signal: controller.signal }
                );

                if (reqId !== searchRequestIdRef.current) return;

                // Auto-refresh token and retry once if 401 Unauthorized occurs
                // (force the refresh — a revoked-but-unexpired token would
                // otherwise be returned unchanged and 401 identically)
                if (res.status === 401) {
                  token = await getValidSpotifyAccessToken(true);
                  if (token) {
                    res = await fetchWithTimeoutRetry(
                      searchUrl,
                      { headers: { Authorization: `Bearer ${token}` } },
                      { timeoutMs: 6000, retries: 1, signal: controller.signal }
                    );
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
              )}&entity=song&limit=50&country=IN`;
              const itunesRawPromise = fetchWithTimeoutRetry(
                itunesUrl,
                {},
                { timeoutMs: 6000, retries: 0, signal: controller.signal }
              )
                .then((r) => (r.ok ? r.json() : null))
                .catch(() => null);
              const audiusRawPromise = musicBackendGet(
                `/api/music/search?q=${encodeURIComponent(trimmed)}&source=audius`,
                { timeoutMs: 6000, signal: controller.signal }
              )
                .then(({ data }) => data)
                .catch(() => null);

              // High-fidelity fallback: query YouTube backend catalog first for latest releases & movie soundtracks
              try {
                const { data: ytData } = await musicBackendGet(
                  `/api/music/search?q=${encodeURIComponent(trimmed)}&source=youtube`,
                  { timeoutMs: 6000, signal: controller.signal }
                );
                if (reqId !== searchRequestIdRef.current) return;
                songs = youtubeFallbackSongs(ytData);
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
                  songs = itunesFallbackSongs(itunesData);
                } catch (itunesErr) {
                  console.warn('[iTunes search fallback error]:', itunesErr);
                }
              }

              // Final fallback if both returned empty (also prefetched)
              if (songs.length === 0) {
                try {
                  const fallbackList = await audiusRawPromise;
                  if (reqId !== searchRequestIdRef.current) return;
                  songs = audiusFallbackSongs(fallbackList);
                } catch {}
              }
            }
          } else if (selectedSource === 'youtube') {
            // Route through backend cached search service (server-side
            // key + shared cache; solo/waiting served, PR #35)
            const { data, stale } = await musicBackendGet(
              `/api/music/search?q=${encodeURIComponent(trimmed)}&source=youtube`,
              { timeoutMs: 7000, signal: controller.signal }
            );
            if (reqId !== searchRequestIdRef.current) return;
            if (stale) setStaleNote('Showing earlier results — fresh YouTube search is unavailable right now.');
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
            let backendSongs: Song[] = [];
            let backendFailed = false;
            try {
              const { data } = await musicBackendGet(
                `/api/music/search?q=${encodeURIComponent(trimmed)}&source=audius`,
                { timeoutMs: 7000, signal: controller.signal }
              );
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

          setResults(dedupePool(songs).slice(0, POOL_MAX));
        } catch (err) {
          if (reqId === searchRequestIdRef.current && (err as Error).name !== 'AbortError') {
            console.warn('[music-search] search error:', err);
            if (err instanceof MusicServiceError) {
              setSearchError(musicErrorMessage(err.code, 'Search'));
            } else {
              const msg = (err as Error)?.message || 'Search failed — tap to retry';
              setSearchError(msg.includes('Spotify') ? msg : 'Search failed — tap to retry');
            }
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
      // The old login stays until the new one is saved: closing the
      // Spotify page must not log the driver out.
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

  // Banner retry (PR #35): the error banner used to reconnect
  // Spotify (wrong for a network/quota failure) or do nothing at
  // all. It now re-runs exactly what failed.
  const retryMusicLoad = useCallback(() => {
    setSearchError(null);
    setStaleNote(null);
    if (query.trim().length >= 2) {
      searchCache.delete(`${selectedSource}:${query.trim().toLowerCase()}`);
      handleQueryChange(query);
    } else {
      topHitsCache.delete(selectedSource);
      setResults([]);
      setLoadNonce((n) => n + 1);
    }
  }, [query, selectedSource, handleQueryChange]);

  const openSpotifyApp = useCallback(async () => {
    // Deep-link the Spotify app so it registers a Connect device;
    // fall back to the web player when the app is absent. This is a
    // deliberate user tap on an actionable banner, never an
    // automatic redirect mid-drive.
    try {
      const canOpen = await Linking.canOpenURL('spotify://');
      await Linking.openURL(canOpen ? 'spotify://' : 'https://open.spotify.com');
    } catch {
      try {
        await Linking.openURL('https://open.spotify.com');
      } catch {}
    }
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
        const proActive = await hasProAccess();
        setIsPro(proActive);
        if (!proActive) {
          setPaywallOpen(true);
          return;
        }

        setSelectedSource('spotify');
        setResults([]);
        setQuery('');
        void audioService.warmSpotifyConnect().catch(() => {});

        const summary = await getSpotifyAccountSummary();
        setSpotifyAccount(summary);
        setSpotifyLinked(Boolean(summary));
        return;
      }

      if (source === 'youtube') {
        const proActive = await hasProAccess();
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
  //
  // Source decision (PR #35), after the solo-session evidence where a
  // Spotify top-track tap spun and died with a generic toast:
  // - Solo/waiting Spotify pick: Spotify Connect FIRST (exact
  //   recording, background-safe, no quota; an inactive phone is
  //   woken by transfer in prepare). The old order cross-matched
  //   serially through the backend first — every leg gated on a
  //   paired drive, so solo it was pure delay before the real
  //   failure. Cross-match (parallel Audius/YouTube, cached) is now
  //   the fallback when Connect is unavailable: no device, free
  //   tier, no token, Spotify refusal.
  // - Paired Spotify pick: shared in-app stream first, because the
  //   others may have no Spotify/Premium; every car must be able
  //   to play the same thing. Connect remains the sender fallback
  //   if no stream matches, and the receiver resolves its own copy.
  // - The invite broadcasts WHILE the sender prepares (the receiver's
  //   prepare and the sender's prepare overlap instead of adding);
  //   AppContext's music_ready handler waits for sender readiness
  //   before scheduling the start.
  const selectSongInner = useCallback(
    async (song: Song) => {
      const gen = ++selectionGenerationRef.current;
        unansweredRef.current = false;
      const statusGen = ++trackStatusGenerationRef.current;
      setLoadingAudioId(song.id);
      setPlaybackAction(null);
      // A fresh user selection always routes normally (PR #23): any
      // background-safe override left over from the previous track
      // dies here — even when the same song is re-tapped.
      dispatch({ type: 'SET_PATH_OVERRIDE', payload: null });
      dispatch({
        type: 'SET_CURRENT_SONG',
        payload: { ...song, addedByUserId: user?.id },
      });
      dispatch({ type: 'SET_SYNC_STATUS', payload: 'syncing' });

      // Remember the list this song was picked from — Skip next/prev
      // must cycle THAT list.
      if (resultsRef.current.length > 0) {
        skipContextRef.current = resultsRef.current;
      }

      setIsSearchFocused(false);
      Keyboard.dismiss();
      // Instant feedback + whole-card visibility (PR #37): scroll on
      // tap, not after the (possibly slow) start settles. If the card
      // mounts with this selection, onLayout completes the scroll.
      lastScrolledSongRef.current = song.id;
      scrollCardIntoView(song.id);

      const partnerConnected = !!partner?.isConnected || groupConnected;
      const isSpotifyPick = song.source === 'spotify';

      try {
        let audioUrl = '';
        let resolvedYoutubeVideoId = song.youtubeVideoId;
        if (song.source === 'audius') {
          audioUrl = song.audioUrl || audioUrlCache.current[song.id] || '';
          if (!audioUrl) {
            // AUDIUS FAST PATH: prepare immediately against the
            // public Audius stream URL; a cached backend-resolved
            // URL still wins when one exists.
            audioUrl = `https://api.audius.co/v1/tracks/${encodeURIComponent(song.id)}/stream?app_name=ParallelDrive`;
          }
          resolvedYoutubeVideoId = undefined;
        }

        const crossMatch = async (): Promise<boolean> => {
          const result = await resolveCrossMatch(song.title, song.artist || '', {
            searchAudius: async (q) => {
              const { data } = await musicBackendGet(
                `/api/music/search?q=${encodeURIComponent(q)}&source=audius`,
                { timeoutMs: 6000 }
              );
              return Array.isArray(data) ? data : [];
            },
            searchYouTube: async (q) => {
              const { data } = await musicBackendGet(
                `/api/music/search?q=${encodeURIComponent(q)}&source=youtube`,
                { timeoutMs: 6000 }
              );
              return Array.isArray(data) ? data : [];
            },
          }, { durationSec: song.duration });
          if (result?.kind === 'audius' && result.audioUrl) {
            audioUrl = result.audioUrl;
            audioUrlCache.current[song.id] = audioUrl;
            return true;
          }
          if (result?.kind === 'youtube' && result.youtubeVideoId) {
            resolvedYoutubeVideoId = result.youtubeVideoId;
            return true;
          }
          // Last resort: a preview clip the row itself carries.
          if (song.audioUrl) {
            audioUrl = song.audioUrl;
            return true;
          }
          return false;
        };

        if (isSpotifyPick && partnerConnected && !audioUrl && !resolvedYoutubeVideoId) {
          await crossMatch();
          if (gen !== selectionGenerationRef.current) return;
        }

        const makeUnifiedTrack = () => ({
          id: song.id,
          title: cleanHtmlEntities(song.title),
          artist: cleanHtmlEntities(song.artist || ''),
          thumbnail: song.thumbnail,
          duration: song.duration,
          source: song.source || (resolvedYoutubeVideoId ? ('youtube' as const) : 'audius'),
          audioUrl: audioUrl || undefined,
          youtubeVideoId: resolvedYoutubeVideoId,
          uri: song.uri,
          addedByUserId: user?.id,
        });
        let unifiedTrack = makeUnifiedTrack();
        dispatch({ type: 'SET_CURRENT_SONG', payload: unifiedTrack });

        let reportedPlaybackErr = false;
        const onStatusUpdate = (status: any) => {
          if (statusGen !== trackStatusGenerationRef.current) return;
          if (status.songId && status.songId !== song.id) return;
          if (!status.isLoaded && !status.playing) {
            dispatch({ type: 'SET_PLAYING', payload: false });
            dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
            if (!reportedPlaybackErr) {
              reportedPlaybackErr = true;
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
            if (status.playing === true && !unansweredRef.current) {
              dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
            }
            dispatch({
              type: 'UPDATE_POSITION',
              payload: {
                positionMs: status.positionMillis,
                durationMs:
                  status.durationMillis && status.durationMillis > 0
                    ? status.durationMillis
                    : (song.duration || 0) * 1000,
              },
            });
            if (status.didJustFinish) {
              dispatch({ type: 'SET_PLAYING', payload: false });
              dispatch({ type: 'SET_SYNC_STATUS', payload: 'idle' });
              dispatch({ type: 'SET_PATH_OVERRIDE', payload: null });
              const next = autoAdvanceTarget({
                list:
                  skipContextRef.current.length > 0
                    ? skipContextRef.current
                    : resultsRef.current,
                songId: song.id,
                othersConnected: othersConnectedRef.current,
              });
              if (next) {
                setTimeout(() => {
                  // The driver picked something, or a car joined.
                  if (statusGen !== trackStatusGenerationRef.current) return;
                  if (othersConnectedRef.current) return;
                  void handleSelectSongRef.current?.(next);
                }, 400);
              }
            } else if (
              typeof status.playing === 'boolean' &&
              status.playing !== musicStateRef.current.isPlaying
            ) {
              // What the player really does: a call or another music app
              // can stop it, and the button must not claim otherwise.
              dispatch({ type: 'SET_PLAYING', payload: status.playing });
            }
          }
        };

        // Distinct, actionable failure surface (PR #35): the typed
        // provider error drives the toast AND, when there is a real
        // next step (open Spotify / reconnect), a persistent banner
        // with that button — a toast alone disappears before a
        // driver can act on it.
        const surfaceStartFailure = (fallbackTitle: string) => {
          const info = audioService.getLastPlaybackError();
          dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
          if (info && (info.action === 'open_spotify' || info.action === 'reconnect_spotify')) {
            setPlaybackAction({ error: info, song });
          }
          notify({
            id: `music-start-failed-${Date.now()}`,
            type: 'music',
            priority: 'normal',
            title: info?.title || fallbackTitle,
            message:
              info?.message ||
              (unifiedTrack.source === 'youtube'
                ? 'The video did not start. Check your connection and tap it again.'
                : 'That track did not start. Check your connection and try again.'),
            duration: 5000,
          });
        };

        if (partnerConnected) {
          // Invite first, prepare in parallel (see header note).
          const nextSeq = mintMusicSeq(eventSeq);
          const eventId = newEventId('music-sel');
          dispatch({ type: 'SET_CURRENT_SONG', payload: unifiedTrack });
          dispatch({ type: 'SET_PLAYING', payload: false });
          dispatch({ type: 'SET_SYNC_STATUS', payload: 'syncing' });
          dispatch({ type: 'SET_TICK_AUTHORITY', payload: user?.id ?? null });
          dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
          dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });

          if (channel && user) {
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
          }

          // Prepare budget from the shared timeout source: a cold
          // YouTube boot legitimately needs the full ready window;
          // other sources keep the 10s connected budget.
          const prepareBudget =
            unifiedTrack.source === 'youtube' || unifiedTrack.youtubeVideoId
              ? ytPrepareBudgetMs(youtubeProvider.isColdStart())
              : 10000;
          const preparePromise = audioService.prepareTrack(
            unifiedTrack,
            onStatusUpdate,
            prepareBudget
          );

          const inviteSongId = song.id;
          const startSoloFromInvite = async (announce: boolean) => {
            if (gen !== selectionGenerationRef.current) return;
            // Group handshake still collecting ready members: the
            // hybrid start (all-ready or 7s timeout) owns the
            // start; solo-starting here would restart the group.
            // The manual "Play now" path (announce=false) still
            // forces an immediate start.
            if (announce && handshakePending(eventId)) return;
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
                title: 'No Response Yet',
                message:
                  'Playing on your device — everyone else can still join in from their Music tab.',
                duration: 5000,
              });
            }
            const prepared = await preparePromise;
            if (!prepared) return; // failure path below surfaces it
            if (gen !== selectionGenerationRef.current) return;
            const stopEpoch = audioService.getStopEpoch();
            const started = await audioService.playPreparedAudio(inviteSongId, 0);
            if (!started && audioService.getStopEpoch() !== stopEpoch) return;
            if (started) {
              dispatch({ type: 'SET_PLAYING', payload: true });
              // Connected, but nobody has answered: not "in sync".
              unansweredRef.current = true;
              dispatch({ type: 'SET_SYNC_STATUS', payload: 'idle' });
            } else {
              surfaceStartFailure('Couldn’t Start That Track');
            }
          };
          startSoloFromInviteRef.current = () => {
            void startSoloFromInvite(false);
          };
          setTimeout(() => {
            void startSoloFromInvite(true);
          }, 8000);

          const prepared = await preparePromise;
          if (gen !== selectionGenerationRef.current) return;
          if (gen === selectionGenerationRef.current) {
            setLoadingAudioId(null);
          }
          if (!prepared) {
            // Release the partner from a syncing state we caused:
            // a pause for this event settles their player card.
            if (channel && user) {
              broadcastMusicPause(
                channel,
                0,
                user.displayName || 'Driver',
                song.id,
                user.id,
                user.id,
                eventId,
                nextSeq + 1,
                session?.id,
                getClockOffsetMs()
              );
            }
            surfaceStartFailure('Couldn’t Play That Track');
          }
          // Prepared: music_ready → scheduled start owns the rest.
        } else {
          // Solo/waiting: start local playback immediately. The
          // attempt deadline comes from the shared timeout source
          // (youtubeTimeouts): it must exceed the host's cold ready
          // window + play-confirm, or the UI gives up on a player
          // that is still legitimately booting (the v1.0.27 first-
          // tap failure). Non-YouTube keeps the historical 12s.
          const attemptPlay = async (track: typeof unifiedTrack) => {
            const isYt = track.source === 'youtube' || Boolean(track.youtubeVideoId);
            const cold = isYt && youtubeProvider.isColdStart();
            const budget = attemptBudgetMs({ isYouTube: isYt, cold });
            let statusTimer: ReturnType<typeof setTimeout> | null = null;
            if (cold) {
              setStartStatusText('Starting player…');
              statusTimer = setTimeout(() => setStartStatusText('Loading video…'), 6000);
            }
            const playPromise = audioService.playTrack(
              track,
              0,
              onStatusUpdate,
              track.source === 'audius' ? { immediate: true } : undefined
            );
            try {
              return await Promise.race([
                playPromise.then((ok) => ({ settled: true as const, ok })),
                new Promise<{ settled: false }>((resolve) =>
                  setTimeout(() => resolve({ settled: false }), budget)
                ),
              ]);
            } finally {
              if (statusTimer) clearTimeout(statusTimer);
              if (cold) setStartStatusText(null);
            }
          };

          // A pause during a slow start is not a failure: no error, and
          // no fallback copy that would start playing anyway.
          const stopEpoch = audioService.getStopEpoch();
          const paused = (ok: boolean) => !ok && audioService.getStopEpoch() !== stopEpoch;

          let outcome = await attemptPlay(unifiedTrack);
          if (gen !== selectionGenerationRef.current) return;
          if (paused(outcome.settled && outcome.ok)) {
            dispatch({ type: 'SET_SYNC_STATUS', payload: 'idle' });
            return;
          }

          // Solo Spotify Connect failed: cross-match fallback before
          // giving up (no device / free tier / refusal all land here).
          if (
            outcome.settled &&
            !outcome.ok &&
            isSpotifyPick &&
            !audioUrl &&
            !resolvedYoutubeVideoId
          ) {
            const connectError = audioService.getLastPlaybackError();
            const matched = await crossMatch();
            if (gen !== selectionGenerationRef.current) return;
            if (paused(false)) {
              dispatch({ type: 'SET_SYNC_STATUS', payload: 'idle' });
              return;
            }
            if (matched) {
              unifiedTrack = makeUnifiedTrack();
              dispatch({ type: 'SET_CURRENT_SONG', payload: unifiedTrack });
              outcome = await attemptPlay(unifiedTrack);
              if (gen !== selectionGenerationRef.current) return;
              if (paused(outcome.settled && outcome.ok)) {
                dispatch({ type: 'SET_SYNC_STATUS', payload: 'idle' });
                return;
              }
            } else if (connectError) {
              // Both paths failed: surface the Connect cause — it is
              // the one with an actionable next step.
              if (gen === selectionGenerationRef.current) setLoadingAudioId(null);
              dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
              if (
                connectError.action === 'open_spotify' ||
                connectError.action === 'reconnect_spotify'
              ) {
                setPlaybackAction({ error: connectError, song });
              }
              notify({
                id: `music-start-failed-${Date.now()}`,
                type: 'music',
                priority: 'normal',
                title: connectError.title,
                message: connectError.message,
                duration: 5000,
              });
              return;
            }
          }

          if (gen === selectionGenerationRef.current) {
            setLoadingAudioId(null);
          }
          if (!outcome.settled) {
            if (gen === selectionGenerationRef.current) {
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
          if (outcome.ok) {
            setPlaybackAction(null);
            dispatch({ type: 'SET_PLAYING', payload: true });
            dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
            dispatch({ type: 'SET_TICK_AUTHORITY', payload: user?.id ?? null });
          } else {
            surfaceStartFailure('Couldn’t Start That Track');
          }
        }
      } catch (err) {
        console.warn('[music] track load error:', err);
        dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
      } finally {
        setLoadingAudioId((cur) => (cur === song.id ? null : cur));
      }
    },
    [channel, user, session?.id, eventSeq, partner?.isConnected, partner?.displayName, groupConnected, dispatch, notify, scrollCardIntoView]
  );
  const handleSelectSong = useCallback(
    async (song: Song) => {
      if (!tapGuard.tryAcquire(`song:${song.id}`)) return;
      try {
        await selectSongInner(song);
      } finally {
        tapGuard.release(`song:${song.id}`);
      }
    },
    [tapGuard, selectSongInner]
  );
  handleSelectSongRef.current = handleSelectSong;

  // Play / Pause Toggle
  const playPauseInner = useCallback(async () => {
    if (!currentSong) return;

    try {
      if (isPlaying) {
        // A pause must also cancel this device's own pending scheduled
        // resume — the pause branch used to leave the 600ms resume timer
        // armed (and the generation untouched), so play-then-pause
        // within the margin resumed itself.
        ++selectionGenerationRef.current;
        if (localResumeTimerRef.current) {
          clearTimeout(localResumeTimerRef.current);
          localResumeTimerRef.current = null;
        }
        await audioService.pauseAudio();
        const nextSeq = mintMusicSeq(eventSeq);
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
        const nextSeq = mintMusicSeq(eventSeq);

        if (channel && user && (partner?.isConnected || groupConnected)) {
          // Scheduled resume: name a shared server instant ahead and
          // resume locally at that same instant. Margin sized to the
          // player (PR #35): YouTube's bridge needs more than a
          // native/Connect resume; the old flat 600ms paid worst-case
          // on every resume.
          // Margin must cover broadcast delivery PLUS the partner's
          // start lead (unknown path → assume the slowest, YouTube
          // 550ms), or their pre-fire instant is already past when
          // the broadcast lands and resume skew returns.
          // An Audius song is native in every car, so it needs less.
          const link = getClockQuality();
          const marginMs = resumeMarginMs(
            currentSong.source === 'audius' &&
              playbackPathKind(audioService.getActiveTrack()) === 'native',
            link.rttMs,
            link.jitterMs
          );
          const eventId = newEventId('music-res');
          const clockOffset = getClockOffsetMs();
          const startAtServerMs = Date.now() + clockOffset + marginMs;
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
          const stopEpoch = audioService.getStopEpoch();
          localResumeTimerRef.current = setTimeout(async () => {
            localResumeTimerRef.current = null;
            if (gen !== selectionGenerationRef.current) return;
            // Another car paused before the shared resume moment.
            if (audioService.getStopEpoch() !== stopEpoch) return;
            const resumed = await audioService.resumeAudio();
            if (audioService.getStopEpoch() !== stopEpoch) return;
            if (!resumed) {
              await handleSelectSong(songToPlay);
              return;
            }
            dispatch({ type: 'SET_PLAYING', payload: true });
          }, Math.max(
            0,
            marginMs - startLeadMs(playbackPathKind(audioService.getActiveTrack()))
          ));
        } else {
          const stopEpoch = audioService.getStopEpoch();
          const resumed = await audioService.resumeAudio();
          if (gen !== selectionGenerationRef.current) return;
          if (audioService.getStopEpoch() !== stopEpoch) return;

          if (!resumed) {
            await handleSelectSong(songToPlay);
            return;
          }

          dispatch({ type: 'SET_PLAYING', payload: true });
          dispatch({ type: 'SET_TICK_AUTHORITY', payload: tickAuthorityUserId || (user?.id ?? null) });
          dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: nextSeq });
          if (channel && user) {
            const eventId = newEventId('music-res');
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
  }, [currentSong, isPlaying, channel, user, activeEventId, tickAuthorityUserId, eventSeq, session?.id, dispatch, handleSelectSong, partner?.isConnected, groupConnected]);

  const handlePlayPause = useCallback(async () => {
    // PR-4: a transport double-tap must not pause+resume (two
    // broadcasts, seq churn) while the first toggle settles.
    if (!tapGuard.tryAcquire('transport')) return;
    try {
      await playPauseInner();
    } finally {
      tapGuard.release('transport');
    }
  }, [tapGuard, playPauseInner]);

  // Scrub / Seek
  const handleSeekComplete = useCallback(
    async (value: number) => {
      const ms = Math.round(value);
      if (!isFinite(ms) || ms < 0 || !currentSong) return;

      const activeTrack = audioService.getActiveTrack();
      if (!activeTrack || activeTrack.songId !== currentSong.id || activeTrack.status === 'error') {
        return;
      }

      await audioService.seekAudio(ms);
      const nextSeq = mintMusicSeq(eventSeq);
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
          session?.id,
          getClockOffsetMs()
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
      const target = skipTarget(list, currentSong?.id, direction);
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

  const handleToggleMutedSender = useCallback(
    (userId: string) => {
      const next = toggleMutedSender(mutedMusicSenderIds, userId);
      dispatch({ type: 'SET_MUTED_MUSIC_SENDERS', payload: next });
      AsyncStorage.setItem(MUTED_MUSIC_SENDERS_KEY, JSON.stringify(next)).catch(
        () => {}
      );
    },
    [dispatch, mutedMusicSenderIds]
  );

  const artworkUrl = getTrackArtwork(currentSong);
  const artworkSource = useMemo(() => (artworkUrl ? { uri: artworkUrl } : null), [artworkUrl]);

  const isCurrentSourceActive = Boolean(currentSong && selectedSource === currentSong.source);
  const isYouTubeEngine = Boolean(
    currentSong && (currentSong.source === 'youtube' || currentSong.youtubeVideoId)
  );
  const showVideoCanvas = Boolean(isCurrentSourceActive && isYouTubeEngine && ytPlayerMode === 'video');

  // PR #37 perf: stable list callbacks. Position ticks re-render this
  // component ~2x/sec while playing; inline renderItem/keyExtractor/
  // getItemLayout identities used to churn every mounted row with
  // them. These only change when playing/loading identity changes.
  const keyExtractor = useCallback((item: Song) => songPoolKey(item), []);
  const getItemLayout = useCallback(
    (_data: ArrayLike<Song> | null | undefined, index: number) => ({
      length: SONG_ROW_HEIGHT + 8,
      offset: (SONG_ROW_HEIGHT + 8) * index,
      index,
    }),
    []
  );
  const currentSongId = currentSong?.id;
  const renderSongRow = useCallback(
    ({ item }: { item: Song }) => (
      <SongRow
        song={item}
        isPlaying={isPlaying && currentSongId === item.id}
        isLoading={loadingAudioId === item.id}
        onPress={handleSelectSong}
      />
    ),
    [isPlaying, currentSongId, loadingAudioId, handleSelectSong]
  );

  // Rendered as JSX element (not a changing function constructor) so FlatList reconciles
  // header views in place without unmounting images/WebView/touchables every 500ms tick.
  const listHeaderElement = (
      <View style={styles.listHeaderContainer}>
        {/* ── Late-join card: a partner invite that outlives its 9s
            notification. Rendered while music.pendingInvite is parked
            in AppContext; JOIN runs the same accept handshake the
            notification's SYNC button would have. ── */}
        {music.pendingInvite && (
          <View style={[styles.joinInviteCard, { backgroundColor: colors.cobaltFill }]}>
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
          <View style={styles.playerWrapper} onLayout={onPlayerCardLayout}>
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
                    disabled={tapGuard.isBusy('transport')}
                    // 36dp visual, 44dp touch target.
                    hitSlop={{ top: 4, bottom: 4, left: 4, right: 4 }}
                    style={[styles.miniPlayBtnGlass, tapGuard.isBusy('transport') && { opacity: 0.55 }]}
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
                              : connectedNames.length > 0 && connectionQuality !== 'offline'
                              ? '#10B981'
                              : '#60A5FA',
                        },
                      ]}
                    />
                    <Text style={styles.syncBadgeText}>
                      {musicSyncLabel(connectedNames, syncStatus, connectionQuality === 'offline')}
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
                groupConnected &&
                syncStatus === 'syncing' &&
                currentSong &&
                !isPlaying && (
                  <TouchableOpacity
                    onPress={() => startSoloFromInviteRef.current?.()}
                    style={styles.playNowBtn}
                    activeOpacity={0.85}
                    accessibilityRole="button"
                    accessibilityLabel="Play now without waiting for the group"
                  >
                    <AppIcon name="play" size={13} color="#0A122A" />
                    <Text style={styles.playNowBtnText}>Play now</Text>
                  </TouchableOpacity>
                )}

              {/* 3. Persistent YouTube Host Stage (Always mounted at full dimensions for WebView stability) */}
              {(isYouTubeEngine ||
                shouldPrewarmYouTube({
                  selectedSource,
                  prewarmVideoId,
                  preview: Boolean(previewOverrides),
                })) &&
                !previewOverrides && (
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
                  <YouTubePlayerHost collapsed={!showVideoCanvas} prewarmVideoId={prewarmVideoId} />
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
                          transition={0}
                          recyclingKey={currentSong.id}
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
                  {startStatusText && (
                    <Text style={styles.stallHintText}>{startStatusText}</Text>
                  )}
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
                        {[cleanHtmlEntities(currentSong.artist || ''), addedBy]
                          .filter(Boolean)
                          .join(' · ')}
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
                        disabled={tapGuard.isBusy('transport')}
                        style={[styles.heroPlayButton, tapGuard.isBusy('transport') && { opacity: 0.55 }]}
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
                  <LiveMusicScrubber
                    isPlaying={isPlaying}
                    fallbackDurationMs={
                      currentSong?.duration ? currentSong.duration * 1000 : 0
                    }
                    onSeekComplete={handleSeekComplete}
                    previewPositionMs={previewOverrides?.previewProgressMs}
                    previewDurationMs={previewOverrides?.previewDurationMs}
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
                        ? 'Account linked · Streams in-app across every car'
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

        {/* Group auto-accept (Phase 3A): Always-Allow covers the
            whole group; muting a member makes only their picks
            prompt. Local setting, never broadcast. */}
        {alwaysAllowMusic && rosterOthers.length > 1 && (
          <View
            style={[
              styles.queueRow,
              {
                backgroundColor: isDark ? colors.surface : colors.surface,
                borderColor: colors.line,
                flexDirection: 'column',
                alignItems: 'stretch',
              },
            ]}
          >
            <Text style={[styles.queueSubtitle, { color: colors.onSurfaceVariant }]}>
              Auto-accept picks from
            </Text>
            {rosterOthers.map((member) => (
              <View
                key={member.userId}
                style={{
                  flexDirection: 'row',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  paddingVertical: 6,
                }}
              >
                <Text style={[styles.queueTitle, { color: colors.onBackground }]}>
                  {member.displayName}
                </Text>
                <Switch
                  value={!mutedMusicSenderIds.includes(member.userId)}
                  onValueChange={() => handleToggleMutedSender(member.userId)}
                  trackColor={{ false: colors.line, true: colors.cobalt }}
                  thumbColor="#FFFFFF"
                  accessibilityLabel={`Auto-accept picks from ${member.displayName}`}
                />
              </View>
            ))}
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

        {/* ── Actionable playback failure (PR #35): e.g. no Spotify
            device — persistent banner with the real next step,
            instead of a generic toast that vanishes. ── */}
        {playbackAction && (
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
              {playbackAction.error.title}
            </Text>
            <Text style={[styles.forbiddenMeta, { color: colors.onSurfaceVariant }]}>
              {playbackAction.error.message}
            </Text>
            <View style={{ flexDirection: 'row', marginTop: 10 }}>
              {playbackAction.error.action === 'open_spotify' && (
                <TouchableOpacity
                  onPress={openSpotifyApp}
                  style={[styles.spotifyConnectPill, { backgroundColor: '#1DB954', marginRight: 10 }]}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="Open Spotify app"
                >
                  <Text style={[styles.spotifyConnectPillText, { color: '#FFFFFF' }]}>
                    Open Spotify
                  </Text>
                </TouchableOpacity>
              )}
              {playbackAction.error.action === 'reconnect_spotify' && (
                <TouchableOpacity
                  onPress={handleConnectSpotify}
                  style={[styles.spotifyConnectPill, { backgroundColor: '#1DB954', marginRight: 10 }]}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel="Reconnect Spotify account"
                >
                  <Text style={[styles.spotifyConnectPillText, { color: '#FFFFFF' }]}>
                    Reconnect Spotify
                  </Text>
                </TouchableOpacity>
              )}
              <TouchableOpacity
                onPress={() => {
                  const song = playbackAction.song;
                  setPlaybackAction(null);
                  void handleSelectSongRef.current?.(song);
                }}
                style={[
                  styles.spotifyConnectPill,
                  { backgroundColor: isDark ? 'rgba(255,255,255,0.12)' : 'rgba(10,18,48,0.08)' },
                ]}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel="Retry playing this track"
              >
                <Text style={[styles.spotifyConnectPillText, { color: colors.onBackground }]}>
                  Retry track
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* ── Offline / weak-network state (PR #35): named, not a
            spinner. Cached rows stay usable underneath. ── */}
        {connectionQuality !== 'live' && (
          <View
            style={[
              styles.errorBanner,
              {
                backgroundColor: isDark ? 'rgba(245, 158, 11, 0.12)' : 'rgba(245, 158, 11, 0.10)',
                borderColor: '#F59E0B',
              },
            ]}
          >
            <Text style={[styles.errorText, { color: colors.onBackground }]}>
              {connectionQuality === 'offline'
                ? 'You appear to be offline — showing what’s already loaded. Playback will retry when the connection returns.'
                : 'Weak connection — searches and starts may take a few seconds.'}
            </Text>
          </View>
        )}

        {/* ── Stale chart note: usable rows, honest freshness ── */}
        {staleNote && !searchError && (
          <TouchableOpacity
            onPress={retryMusicLoad}
            activeOpacity={0.8}
            style={[
              styles.errorBanner,
              {
                backgroundColor: isDark ? 'rgba(245, 158, 11, 0.12)' : 'rgba(245, 158, 11, 0.10)',
                borderColor: '#F59E0B',
              },
            ]}
          >
            <Text style={[styles.errorText, { color: colors.onBackground }]}>{staleNote}</Text>
          </TouchableOpacity>
        )}

        {/* ── Search / Connection Error Banner — shown for ALL
            sources, tap re-runs what failed (PR #35). ── */}
        {searchError && (
          <TouchableOpacity
            onPress={retryMusicLoad}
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

        {/* ── Section Title + Shuffle (PR #37) ── */}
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
          {results.length > VISIBLE_PAGE_SIZE && (
            <TouchableOpacity
              onPress={handleShuffleSection}
              activeOpacity={0.75}
              style={[
                styles.shuffleBtn,
                { backgroundColor: isDark ? 'rgba(255,255,255,0.08)' : 'rgba(10,18,48,0.06)' },
              ]}
              accessibilityRole="button"
              accessibilityLabel="Shuffle songs"
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <AppIcon name="shuffle" size={14} color={colors.cobalt} />
              <Text style={[styles.shuffleBtnText, { color: colors.cobalt }]}>Shuffle</Text>
            </TouchableOpacity>
          )}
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
              <View style={[styles.proBadge, { backgroundColor: colors.cobaltFill }]}>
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
              <View style={[styles.proBadge, { backgroundColor: colors.cobaltFill }]}>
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
      {/* PR #41: no Animated wrapper around the FlatList. Animating
          opacity/translateY on the whole list (header included)
          promoted it to a hardware layer whose stale copy ghosted
          over the new page during track/shuffle transitions, and
          taxed every scroll frame. Shuffle swap is instant. */}
      <FlatList
        ref={listRef}
        data={visibleResults}
        keyExtractor={keyExtractor}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        ListHeaderComponent={listHeaderElement}
        contentContainerStyle={[
          styles.resultsListContent,
          { paddingBottom: bottomContentPadding },
        ]}
        scrollIndicatorInsets={{ bottom: Math.max(0, bottomContentPadding - 40) }}
        style={styles.resultsArea}
        initialNumToRender={VISIBLE_PAGE_SIZE}
        maxToRenderPerBatch={VISIBLE_PAGE_SIZE}
        updateCellsBatchingPeriod={40}
        windowSize={3}
        getItemLayout={getItemLayout}
        // PR #40: removeClippedSubviews OFF. With only 10 mounted
        // rows it bought nothing, and on Android it is a known
        // cause of header/list content failing to reappear after
        // scroll — indistinguishable from a frozen list.
        removeClippedSubviews={false}
        renderItem={renderSongRow}
        scrollEventThrottle={16}
        onLayout={(event) => {
          listViewportRef.current.height = event.nativeEvent.layout.height;
        }}
        onContentSizeChange={(_width, height) => {
          listViewportRef.current.contentHeight = height;
        }}
        onScroll={(event) => {
          // Ref only — scrolling must never re-render the tab.
          listViewportRef.current.offset = event.nativeEvent.contentOffset.y;
        }}
        onScrollBeginDrag={() => {
          // User grabbed the list: cancel any pending programmatic
          // card scroll. PR #40: do NOT snap scrollToOffset back
          // to the current offset — that fought the user's drag
          // (each grab re-anchored the list), reading as 'cannot
          // scroll at all' when a card scroll was in flight.
          pendingCardScrollRef.current = null;
          programmaticScrollRef.current = false;
        }}
        onMomentumScrollEnd={() => {
          programmaticScrollRef.current = false;
        }}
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

// PR #41: memoised so ActiveDriveScreen re-renders (GPS, freshness
// tick, nav state) never cascade into the music list. Its own
// selector subscriptions still update it when music state changes.
const MusicTab = React.memo(MusicTabInner);
export default MusicTab;

const styles = StyleSheet.create({
  container: {
    flex: 1,
    minHeight: 0,
    overflow: 'hidden',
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
    minHeight: 0,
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
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  shuffleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: BorderRadius.pill,
  },
  shuffleBtnText: {
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 0.3,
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
