import React, {
  createContext,
  useContext,
  useReducer,
  useRef,
  useCallback,
  useEffect,
  ReactNode,
} from 'react';
import { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from '../services/supabaseClient';
import { calculateProximity } from '../utils/proximity';
import * as locationService from '../services/locationService';
import * as audioService from '../services/audioPlayerService';
import { authFetch } from '../services/supabaseClient';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface Song {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: number;
  audioUrl?: string;
}

export interface ProximityData {
  distance: number;
  direction: string;
  etaMinutes: number;
}

export interface DestinationData {
  name: string;
  lat: number;
  lng: number;
}

export interface IncomingEvent {
  id: string;
  type:
    | 'music_play'
    | 'music_pause'
    | 'music_seek'
    | 'music_tick'
    | 'vibe_sent'
    | 'quick_message'
    | 'destination_changed';
  data: Record<string, unknown>;
  timestamp: number;
}

export interface AppState {
  user: { id: string; displayName: string } | null;
  authReady: boolean;
  session: {
    id: string;
    code: string;
    status: 'waiting' | 'active' | 'ended';
  } | null;
  partner: {
    id: string;
    displayName: string;
    isConnected: boolean;
    proximity: ProximityData | null;
    lastSeen: number | null;
  } | null;
  myLocation: { latitude: number; longitude: number } | null;
  myDestination: DestinationData | null;
  music: {
    currentSong: Song | null;
    isPlaying: boolean;
    positionMs: number;
    durationMs: number;
    /** 'auto' = partner song auto-plays; 'ask' = show "Play Together?" banner */
    syncMode: 'auto' | 'ask';
    partnerSyncRequest: { song: Song; fromName: string; positionMs: number } | null;
  };
  incomingEvents: IncomingEvent[];
}

// ─── Actions ──────────────────────────────────────────────────────────────────

export type AppAction =
  | { type: 'AUTH_READY'; payload: { id: string; displayName: string } | null }
  | { type: 'SET_USER'; payload: { id: string; displayName: string } }
  | { type: 'SET_SESSION'; payload: AppState['session'] }
  | { type: 'CLEAR_SESSION' }
  | { type: 'SET_PARTNER'; payload: AppState['partner'] }
  | { type: 'PARTNER_CONNECTED'; payload: { id: string; displayName: string } }
  | { type: 'PARTNER_DISCONNECTED' }
  | { type: 'UPDATE_PARTNER_PROXIMITY'; payload: ProximityData }
  | { type: 'SET_MY_LOCATION'; payload: { latitude: number; longitude: number } }
  | { type: 'SET_MY_DESTINATION'; payload: DestinationData | null }
  | { type: 'SET_CURRENT_SONG'; payload: Song | null }
  | { type: 'SET_AUDIO_URL'; payload: { songId: string; audioUrl: string } }
  | { type: 'SET_PLAYING'; payload: boolean }
  | { type: 'UPDATE_POSITION'; payload: { positionMs: number; durationMs?: number } }
  | { type: 'TOGGLE_SYNC_MODE' }
  | { type: 'SET_PARTNER_SYNC_REQUEST'; payload: AppState['music']['partnerSyncRequest'] }
  | { type: 'ADD_INCOMING_EVENT'; payload: IncomingEvent }
  | { type: 'DISMISS_EVENT'; payload: string };

// ─── Initial State ────────────────────────────────────────────────────────────

const initialMusic: AppState['music'] = {
  currentSong: null,
  isPlaying: false,
  positionMs: 0,
  durationMs: 0,
  syncMode: 'ask',
  partnerSyncRequest: null,
};

const initialState: AppState = {
  user: null,
  authReady: false,
  session: null,
  partner: null,
  myLocation: null,
  myDestination: null,
  music: initialMusic,
  incomingEvents: [],
};

// ─── Reducer ──────────────────────────────────────────────────────────────────

function reducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'AUTH_READY':
      return { ...state, authReady: true, user: action.payload };

    case 'SET_USER':
      return { ...state, user: action.payload };

    case 'SET_SESSION':
      return { ...state, session: action.payload };

    case 'CLEAR_SESSION':
      return {
        ...state,
        session: null,
        partner: null,
        myLocation: null,
        myDestination: null,
        music: initialMusic,
        incomingEvents: [],
      };

    case 'SET_PARTNER':
      return { ...state, partner: action.payload };

    case 'PARTNER_CONNECTED':
      return {
        ...state,
        partner: {
          id: action.payload.id,
          displayName: action.payload.displayName,
          isConnected: true,
          proximity: state.partner?.proximity ?? null,
          lastSeen: Date.now(),
        },
        session: state.session ? { ...state.session, status: 'active' } : null,
      };

    case 'PARTNER_DISCONNECTED':
      return {
        ...state,
        partner: state.partner ? { ...state.partner, isConnected: false } : null,
      };

    case 'UPDATE_PARTNER_PROXIMITY':
      return {
        ...state,
        partner: state.partner
          ? {
              ...state.partner,
              proximity: action.payload,
              lastSeen: Date.now(),
              isConnected: true,
            }
          : null,
      };

    case 'SET_MY_LOCATION':
      return { ...state, myLocation: action.payload };

    case 'SET_MY_DESTINATION':
      return { ...state, myDestination: action.payload };

    case 'SET_CURRENT_SONG':
      return {
        ...state,
        music: {
          ...state.music,
          currentSong: action.payload,
          isPlaying: action.payload !== null,
          positionMs: 0,
          partnerSyncRequest: null,
        },
      };

    case 'SET_AUDIO_URL':
      return {
        ...state,
        music: {
          ...state.music,
          currentSong:
            state.music.currentSong?.id === action.payload.songId
              ? { ...state.music.currentSong, audioUrl: action.payload.audioUrl }
              : state.music.currentSong,
        },
      };

    case 'SET_PLAYING':
      return { ...state, music: { ...state.music, isPlaying: action.payload } };

    case 'UPDATE_POSITION':
      return {
        ...state,
        music: {
          ...state.music,
          positionMs: action.payload.positionMs,
          durationMs: action.payload.durationMs ?? state.music.durationMs,
        },
      };

    case 'TOGGLE_SYNC_MODE':
      return {
        ...state,
        music: {
          ...state.music,
          syncMode: state.music.syncMode === 'auto' ? 'ask' : 'auto',
        },
      };

    case 'SET_PARTNER_SYNC_REQUEST':
      return {
        ...state,
        music: { ...state.music, partnerSyncRequest: action.payload },
      };

    case 'ADD_INCOMING_EVENT':
      return {
        ...state,
        incomingEvents: [...state.incomingEvents, action.payload].slice(-10),
      };

    case 'DISMISS_EVENT':
      return {
        ...state,
        incomingEvents: state.incomingEvents.filter((e) => e.id !== action.payload),
      };

    default:
      return state;
  }
}

// ─── Contexts ─────────────────────────────────────────────────────────────────

const AppStateContext = createContext<AppState>(initialState);
const AppDispatchContext = createContext<React.Dispatch<AppAction>>(() => {});
const AppChannelContext = createContext<React.MutableRefObject<RealtimeChannel | null>>({
  current: null,
});
const SetupChannelContext = createContext<(sessionId: string, userId: string) => RealtimeChannel | null>(
  () => null
);

export function useAppState(): AppState {
  return useContext(AppStateContext);
}

export function useAppDispatch(): React.Dispatch<AppAction> {
  return useContext(AppDispatchContext);
}

export function useChannel(): RealtimeChannel | null {
  return useContext(AppChannelContext).current;
}

export function useSetupChannel(): (sessionId: string, userId: string) => RealtimeChannel | null {
  return useContext(SetupChannelContext);
}

// ─── Provider ─────────────────────────────────────────────────────────────────

export function AppProvider({ children }: { children: ReactNode }): React.ReactElement {
  const [state, dispatch] = useReducer(reducer, initialState);
  const channelRef = useRef<RealtimeChannel | null>(null);

  /**
   * Always-current reference to myLocation.
   * The location_update broadcast handler uses this so it never closes over stale state.
   */
  const myLocationRef = useRef<{ latitude: number; longitude: number } | null>(null);
  myLocationRef.current = state.myLocation;

  /**
   * Always-current reference to syncMode for the music_play handler.
   */
  const syncModeRef = useRef<'auto' | 'ask'>('ask');
  syncModeRef.current = state.music.syncMode;

  const musicRef = useRef(state.music);
  musicRef.current = state.music;

  const userRef = useRef(state.user);
  userRef.current = state.user;

  // Stable session-code reference used by Realtime reconciliation callbacks.
  const appStateSessionCodeRef = useRef(state.session?.code ?? '');
  appStateSessionCodeRef.current = state.session?.code ?? '';

  // ── Anonymous auth ────────────────────────────────────────────
  useEffect(() => {
    let mounted = true;
    let signingIn = false;

    async function signInAnon(attempt = 1): Promise<void> {
      if (signingIn || !mounted) return;
      signingIn = true;
      try {
        const { data, error } = await supabase.auth.signInAnonymously();
        if (!mounted) return;
        if (error) {
          console.warn(`[auth] anonymous sign-in failed (attempt ${attempt}):`, error.message);
          // Retry up to 3 times with exponential backoff (2s, 4s, 8s)
          if (attempt < 3) {
            signingIn = false;
            await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
            return signInAnon(attempt + 1);
          }
          // All retries exhausted — dispatch AUTH_READY with null so UI
          // still renders (user can try creating session manually)
          console.error('[auth] max retries reached — check Supabase anon auth is enabled');
          dispatch({ type: 'AUTH_READY', payload: null });
          return;
        }
        dispatch({
          type: 'AUTH_READY',
          payload: data.user ? { id: data.user.id, displayName: '' } : null,
        });
      } catch (err) {
        console.warn('[auth] network error during sign-in:', (err as Error).message);
        signingIn = false;
        if (attempt < 3) {
          await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
          return signInAnon(attempt + 1);
        }
        dispatch({ type: 'AUTH_READY', payload: null });
      } finally {
        signingIn = false;
      }
    }

    async function initAuth() {
      // 1. Check for an existing persisted session first (works offline)
      const {
        data: { session },
      } = await supabase.auth.getSession();

      if (session?.user && mounted) {
        const { data: userData } = await supabase
          .from('users')
          .select('display_name')
          .eq('id', session.user.id)
          .maybeSingle();

        dispatch({
          type: 'AUTH_READY',
          payload: {
            id: session.user.id,
            displayName: userData?.display_name ?? '',
          },
        });
        return;
      }

      // 2. No existing session — sign in anonymously (with retries)
      await signInAnon();
    }

    initAuth();

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!mounted) return;
      if (!session) {
        signInAnon().catch(console.warn);
      }
    });

    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, []);

  // ── Configure audio session once ──────────────────────────────
  useEffect(() => {
    audioService.configureAudioSession().catch(console.warn);
  }, []);

  // ── Setup Realtime channel ────────────────────────────────────
  const setupChannel = useCallback((sessionId: string, userId: string) => {
    // Tear down previous channel first
    if (channelRef.current) {
      supabase.removeChannel(channelRef.current);
      channelRef.current = null;
    }

    const channel = supabase.channel(`session:${sessionId}`, {
      config: { broadcast: { self: false } },
    });

    // ── location_update ─────────────────────────────────────────
    // Partner broadcasts their raw coords. We calculate proximity locally.
    // Raw coords are NEVER stored in component state or displayed.
    channel.on('broadcast', { event: 'location_update' }, ({ payload }) => {
      const { latitude: partLat, longitude: partLng } = payload as {
        userId: string;
        latitude: number;
        longitude: number;
        timestamp: number;
      };

      const myLoc = myLocationRef.current;
      if (!myLoc) return;

      const proximity = calculateProximity(
        myLoc.latitude,
        myLoc.longitude,
        partLat,
        partLng
      );
      dispatch({ type: 'UPDATE_PARTNER_PROXIMITY', payload: proximity });
    });

    // ── music_sync_request: a newly connected partner asks for the current track
    channel.on('broadcast', { event: 'music_sync_request' }, async () => {
      const music = musicRef.current;
      if (!music.currentSong || !music.isPlaying) return;

      const positionMs = await audioService.getPosition();
      channel.send({
        type: 'broadcast',
        event: 'music_sync_state',
        payload: {
          songId: music.currentSong.id,
          songTitle: music.currentSong.title,
          songArtist: music.currentSong.artist,
          songThumbnail: music.currentSong.thumbnail,
          duration: music.currentSong.duration,
          positionMs,
          userName: userRef.current?.displayName ?? 'Driver',
        },
      }).catch(() => {});
    });

    // ── music_sync_state: recover current playback after a late join/reconnect
    channel.on('broadcast', { event: 'music_sync_state' }, ({ payload }) => {
      const p = payload as {
        songId: string; songTitle: string; songArtist: string; songThumbnail: string;
        positionMs: number; userName: string; duration: number;
      };
      const song: Song = {
        id: p.songId,
        title: p.songTitle,
        artist: p.songArtist,
        thumbnail: p.songThumbnail,
        duration: p.duration,
      };

      if (syncModeRef.current === 'auto') {
        handleAutoSyncPlay(song, p.positionMs, dispatch);
      } else {
        dispatch({
          type: 'SET_PARTNER_SYNC_REQUEST',
          payload: { song, fromName: p.userName, positionMs: p.positionMs },
        });
      }
    });

    // ── music_play ──────────────────────────────────────────────
    channel.on('broadcast', { event: 'music_play' }, ({ payload }) => {
      const p = payload as {
        songId: string;
        songTitle: string;
        songArtist: string;
        songThumbnail: string;
        positionMs: number;
        userName: string;
        duration: number;
      };

      const song: Song = {
        id: p.songId,
        title: p.songTitle,
        artist: p.songArtist,
        thumbnail: p.songThumbnail,
        duration: p.duration,
      };

      if (syncModeRef.current === 'auto') {
        handleAutoSyncPlay(song, p.positionMs, dispatch);
      } else {
        dispatch({
          type: 'SET_PARTNER_SYNC_REQUEST',
          payload: { song, fromName: p.userName, positionMs: p.positionMs },
        });
        dispatch({
          type: 'ADD_INCOMING_EVENT',
          payload: {
            id: `music-${Date.now()}`,
            type: 'music_play',
            data: {
              song,
              fromName: p.userName,
              positionMs: p.positionMs,
            },
            timestamp: Date.now(),
          },
        });
      }
    });

    // ── music_tick: lightweight clock correction while both drivers play ────
    channel.on('broadcast', { event: 'music_tick' }, ({ payload }) => {
      const p = payload as { songId: string; positionMs: number };
      if (syncModeRef.current !== 'auto') return;
      if (musicRef.current.currentSong?.id !== p.songId || !musicRef.current.isPlaying) return;

      const networkCompensation = 250;
      const target = p.positionMs + networkCompensation;
      const local = musicRef.current.positionMs;
      const drift = Math.abs(target - local);

      // Do not continuously seek for tiny jitter; correct only meaningful drift.
      if (drift > 900) {
        audioService.seekAudio(target).catch(console.warn);
        dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: target } });
      }
    });

    // ── music_pause ─────────────────────────────────────────────
    channel.on('broadcast', { event: 'music_pause' }, ({ payload }) => {
      const { positionMs, userName } = payload as {
        positionMs: number;
        userName: string;
      };

      if (syncModeRef.current === 'auto') {
        audioService.pauseAudio().catch(console.warn);
        dispatch({ type: 'SET_PLAYING', payload: false });
        dispatch({ type: 'UPDATE_POSITION', payload: { positionMs } });
      } else {
        dispatch({
          type: 'ADD_INCOMING_EVENT',
          payload: {
            id: `pause-${Date.now()}`,
            type: 'music_pause',
            data: { positionMs, userName },
            timestamp: Date.now(),
          },
        });
      }
    });

    // ── music_seek ──────────────────────────────────────────────
    channel.on('broadcast', { event: 'music_seek' }, ({ payload }) => {
      const { positionMs } = payload as { positionMs: number };
      if (syncModeRef.current === 'auto') {
        audioService.seekAudio(positionMs).catch(console.warn);
        dispatch({ type: 'UPDATE_POSITION', payload: { positionMs } });
      }
    });

    // ── vibe_sent ───────────────────────────────────────────────
    channel.on('broadcast', { event: 'vibe_sent' }, ({ payload }) => {
      dispatch({
        type: 'ADD_INCOMING_EVENT',
        payload: {
          id: `vibe-${Date.now()}`,
          type: 'vibe_sent',
          data: payload as Record<string, unknown>,
          timestamp: Date.now(),
        },
      });
    });

    // ── quick_message ───────────────────────────────────────────
    channel.on('broadcast', { event: 'quick_message' }, ({ payload }) => {
      dispatch({
        type: 'ADD_INCOMING_EVENT',
        payload: {
          id: `msg-${Date.now()}`,
          type: 'quick_message',
          data: payload as Record<string, unknown>,
          timestamp: Date.now(),
        },
      });
    });

    // ── destination_changed ─────────────────────────────────────
    channel.on('broadcast', { event: 'destination_changed' }, ({ payload }) => {
      dispatch({
        type: 'ADD_INCOMING_EVENT',
        payload: {
          id: `dest-${Date.now()}`,
          type: 'destination_changed',
          data: payload as Record<string, unknown>,
          timestamp: Date.now(),
        },
      });
    });

    // ── postgres_changes: sessions ──────────────────────────────
    channel.on(
      'postgres_changes',
      {
        event: 'UPDATE',
        schema: 'public',
        table: 'sessions',
        filter: `id=eq.${sessionId}`,
      },
      (payload) => {
        const newRec = payload.new as {
          partner_id: string | null;
          status: 'waiting' | 'active' | 'ended';
        };

        // Reconcile the session state from the database instead of relying on
        // the old/new row transition. This makes the creator resilient to the
        // race where the join happens before its Realtime subscription is ready.
        dispatch({
          type: 'SET_SESSION',
          payload: {
            id: sessionId,
            code: appStateSessionCodeRef.current || sessionId.slice(0, 6),
            status: newRec.status,
          },
        });

        if (newRec.partner_id && newRec.partner_id !== userId) {
          supabase
            .from('users')
            .select('display_name')
            .eq('id', newRec.partner_id)
            .maybeSingle()
            .then(({ data }) => {
              dispatch({
                type: 'PARTNER_CONNECTED',
                payload: {
                  id: newRec.partner_id!,
                  displayName: data?.display_name ?? 'Driver',
                },
              });
              if (channelRef.current) {
                locationService.startLocationTracking(
                  sessionId,
                  userId,
                  channelRef.current
                );
              }
            })
            .catch(() => {});
        }

        if (newRec.status === 'ended') {
          locationService.stopLocationTracking();
          audioService.unloadAudio().catch(() => {});
          if (channelRef.current) {
            supabase.removeChannel(channelRef.current);
            channelRef.current = null;
          }
          dispatch({ type: 'CLEAR_SESSION' });
        }
      }
    );

    let retryCount = 0;
    const MAX_RETRIES = 3;

    channelRef.current = channel;

    channel.subscribe((status) => {
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        if (retryCount < MAX_RETRIES) {
          retryCount++;
          const delay = 1000 * 2 ** retryCount; // 2s, 4s, 8s
          console.warn(`[channel] subscription issue — retrying in ${delay}ms (attempt ${retryCount})`);
          setTimeout(() => {
            if (channelRef.current === channel) channel.subscribe();
          }, delay);
        } else {
          console.warn('[channel] max retries reached — real-time features may be degraded');
        }
      } else if (status === 'SUBSCRIBED') {
        retryCount = 0;

        // Reconcile the authoritative session state after every successful
        // subscription. This closes the startup race where the partner joins
        // before the creator receives the postgres_changes event.
        authFetch(`/api/sessions/${sessionId}`)
          .then(async (response) => {
            if (!response.ok) return;
            const data = (await response.json()) as {
              id: string;
              code: string;
              status: 'waiting' | 'active' | 'ended';
              creatorId: string;
              partnerId: string | null;
              creatorName: string;
              partnerName: string | null;
            };

            dispatch({
              type: 'SET_SESSION',
              payload: {
                id: data.id,
                code: data.code,
                status: data.status,
              },
            });

            const partnerId =
              data.creatorId === userId ? data.partnerId : data.creatorId;
            const partnerName =
              data.creatorId === userId
                ? data.partnerName
                : data.creatorName;

            if (partnerId && partnerId !== userId) {
              dispatch({
                type: 'PARTNER_CONNECTED',
                payload: {
                  id: partnerId,
                  displayName: partnerName ?? 'Driver',
                },
              });
            }

            if (data.status === 'ended') {
              locationService.stopLocationTracking();
              await audioService.unloadAudio();
              if (channelRef.current === channel) {
                supabase.removeChannel(channel);
                channelRef.current = null;
              }
              dispatch({ type: 'CLEAR_SESSION' });
            }
          })
          .catch(() => {});

        channel.send({
          type: 'broadcast',
          event: 'music_sync_request',
          payload: { userId },
        }).catch(() => {});
      }
    });

    return channel;
  }, []); // stable — all dynamic values accessed via refs

  // Keep synchronized playback tight without sending a high-frequency stream.
  useEffect(() => {
    if (!state.music.isPlaying || !state.music.currentSong) return;

    const timer = setInterval(async () => {
      const ch = channelRef.current;
      const song = musicRef.current.currentSong;
      if (!ch || !song) return;

      const positionMs = await audioService.getPosition();
      ch.send({
        type: 'broadcast',
        event: 'music_tick',
        payload: { songId: song.id, positionMs },
      }).catch(() => {});
    }, 3000);

    return () => clearInterval(timer);
  }, [state.music.isPlaying, state.music.currentSong?.id]);

  return (
    <AppStateContext.Provider value={state}>
      <AppDispatchContext.Provider value={dispatch}>
        <AppChannelContext.Provider value={channelRef}>
          <SetupChannelContext.Provider value={setupChannel}>
            {children}
          </SetupChannelContext.Provider>
        </AppChannelContext.Provider>
      </AppDispatchContext.Provider>
    </AppStateContext.Provider>
  );
}

// ─── Auto-sync play ───────────────────────────────────────────────────────────

/**
 * In auto-sync mode: fetch the audio URL from backend and start playing,
 * compensating for 4G network latency by seeking forward ~500ms.
 */
async function handleAutoSyncPlay(
  song: Song,
  partnerPositionMs: number,
  dispatch: React.Dispatch<AppAction>
): Promise<void> {
  try {
    const networkDelayMs = 500;
    const targetPositionMs = partnerPositionMs + networkDelayMs;

    const response = await authFetch(`/api/music/play/${song.id}`);
    if (!response.ok) {
      console.warn('[music-sync] could not fetch audio URL for auto-sync');
      return;
    }
    const data = (await response.json()) as { audioUrl: string };

    const songWithUrl: Song = { ...song, audioUrl: data.audioUrl };
    dispatch({ type: 'SET_CURRENT_SONG', payload: songWithUrl });

    await audioService.playAudio(data.audioUrl, (status) => {
      if (!status.isLoaded) return;
      dispatch({
        type: 'UPDATE_POSITION',
        payload: {
          positionMs: status.positionMillis,
          durationMs: status.durationMillis,
        },
      });
      if (status.didJustFinish) {
        dispatch({ type: 'SET_PLAYING', payload: false });
      }
    });

    if (targetPositionMs > 1000) {
      await audioService.seekAudio(targetPositionMs);
    }
  } catch (err) {
    console.warn('[music-sync] auto-sync play failed:', (err as Error).message);
  }
}

// ─── Broadcast helpers ────────────────────────────────────────────────────────

export function broadcastVibe(
  channel: RealtimeChannel,
  emoji: string,
  userName: string
): void {
  channel.send({
    type: 'broadcast',
    event: 'vibe_sent',
    payload: { vibeEmoji: emoji, userName },
  });
}

export function broadcastMessage(
  channel: RealtimeChannel,
  message: string,
  userName: string
): void {
  channel.send({
    type: 'broadcast',
    event: 'quick_message',
    payload: { message, userName },
  });
}

export function broadcastMusicPlay(
  channel: RealtimeChannel,
  song: Song,
  positionMs: number,
  userName: string
): void {
  channel.send({
    type: 'broadcast',
    event: 'music_play',
    payload: {
      songId: song.id,
      songTitle: song.title,
      songArtist: song.artist,
      songThumbnail: song.thumbnail,
      duration: song.duration,
      positionMs,
      userName,
    },
  });
}

export function broadcastMusicPause(
  channel: RealtimeChannel,
  positionMs: number,
  userName: string
): void {
  channel.send({
    type: 'broadcast',
    event: 'music_pause',
    payload: { positionMs, userName },
  });
}

export function broadcastMusicSeek(channel: RealtimeChannel, positionMs: number): void {
  channel.send({
    type: 'broadcast',
    event: 'music_seek',
    payload: { positionMs },
  });
}

export function broadcastDestinationChange(
  channel: RealtimeChannel,
  destination: string,
  userName: string
): void {
  channel.send({
    type: 'broadcast',
    event: 'destination_changed',
    payload: { destination, userName },
  });
}
