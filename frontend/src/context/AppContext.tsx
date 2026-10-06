import React, {
  createContext,
  useContext,
  useReducer,
  useRef,
  useCallback,
  useEffect,
  ReactNode,
  useState,
} from 'react';
import { RealtimeChannel } from '@supabase/supabase-js';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { supabase, authFetch } from '../services/supabaseClient';
import { calculateProximity } from '../utils/proximity';
import * as locationService from '../services/locationService';
import * as audioService from '../services/audioPlayerService';
import { useNotification } from './NotificationContext';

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

export interface VibeItem {
  id: string;
  type: 'vibe' | 'message';
  emoji?: string;
  message?: string;
  fromName: string;
}

export interface IncomingEvent {
  id: string;
  type: string;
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
    location?: { latitude: number; longitude: number } | null;
  } | null;
  myLocation: { latitude: number; longitude: number } | null;
  myDestination: DestinationData | null;
  destinationVersion: number;
  alwaysAllowMusic: boolean;
  music: {
    currentSong: Song | null;
    isPlaying: boolean;
    positionMs: number;
    durationMs: number;
    syncStatus: 'idle' | 'syncing' | 'synced';
    partnerSyncRequest: { song: Song; fromName: string; positionMs: number } | null;
  };
  lastVibe: VibeItem | null;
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
  | { type: 'SET_PARTNER_LOCATION'; payload: { latitude: number; longitude: number } }
  | { type: 'SET_MY_LOCATION'; payload: { latitude: number; longitude: number } }
  | { type: 'SET_MY_DESTINATION'; payload: DestinationData | null | { destination: DestinationData | null; version?: number } }
  | { type: 'SET_ALWAYS_ALLOW_MUSIC'; payload: boolean }
  | { type: 'SET_CURRENT_SONG'; payload: Song | null }
  | { type: 'SET_AUDIO_URL'; payload: { songId: string; audioUrl: string } }
  | { type: 'SET_PLAYING'; payload: boolean }
  | { type: 'UPDATE_POSITION'; payload: { positionMs: number; durationMs?: number } }
  | { type: 'SET_SYNC_STATUS'; payload: 'idle' | 'syncing' | 'synced' }
  | { type: 'SET_PARTNER_SYNC_REQUEST'; payload: AppState['music']['partnerSyncRequest'] }
  | { type: 'SET_LAST_VIBE'; payload: VibeItem | null };

// ─── Initial State ────────────────────────────────────────────────────────────

const initialMusic: AppState['music'] = {
  currentSong: null,
  isPlaying: false,
  positionMs: 0,
  durationMs: 0,
  syncStatus: 'idle',
  partnerSyncRequest: null,
};

const initialState: AppState = {
  user: null,
  authReady: false,
  session: null,
  partner: null,
  myLocation: null,
  myDestination: null,
  destinationVersion: 0,
  alwaysAllowMusic: false,
  music: initialMusic,
  lastVibe: null,
};

// ─── Storage Keys ─────────────────────────────────────────────────────────────

const ALWAYS_ALLOW_MUSIC_KEY = '@parallel_drive_always_allow_music';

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
        destinationVersion: 0,
        music: initialMusic,
        lastVibe: null,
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
          location: state.partner?.location ?? null,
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

    case 'SET_PARTNER_LOCATION':
      return {
        ...state,
        partner: state.partner
          ? {
              ...state.partner,
              location: action.payload,
              lastSeen: Date.now(),
              isConnected: true,
            }
          : null,
      };

    case 'SET_MY_LOCATION':
      return { ...state, myLocation: action.payload };

    case 'SET_MY_DESTINATION': {
      if (action.payload && typeof action.payload === 'object' && 'destination' in action.payload) {
        return {
          ...state,
          myDestination: action.payload.destination,
          destinationVersion: action.payload.version ?? Date.now(),
        };
      }
      return {
        ...state,
        myDestination: action.payload as DestinationData | null,
        destinationVersion: Date.now(),
      };
    }

    case 'SET_ALWAYS_ALLOW_MUSIC':
      return { ...state, alwaysAllowMusic: action.payload };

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

    case 'SET_SYNC_STATUS':
      return {
        ...state,
        music: { ...state.music, syncStatus: action.payload },
      };

    case 'SET_PARTNER_SYNC_REQUEST':
      return {
        ...state,
        music: { ...state.music, partnerSyncRequest: action.payload },
      };

    case 'SET_LAST_VIBE':
      return { ...state, lastVibe: action.payload };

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
const OpenDestinationModalContext = createContext<() => void>(() => {});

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

export function useOpenDestinationModal(): () => void {
  return useContext(OpenDestinationModalContext);
}

// ─── Provider ─────────────────────────────────────────────────────────────────

export function AppProvider({
  children,
  openDestinationModal = () => {},
}: {
  children: ReactNode;
  openDestinationModal?: () => void;
}): React.ReactElement {
  const [state, dispatch] = useReducer(reducer, initialState);
  const { notify } = useNotification();

  const channelRef = useRef<RealtimeChannel | null>(null);
  const myLocationRef = useRef<{ latitude: number; longitude: number } | null>(null);
  myLocationRef.current = state.myLocation;

  const musicRef = useRef(state.music);
  musicRef.current = state.music;

  const userRef = useRef(state.user);
  userRef.current = state.user;

  const alwaysAllowRef = useRef(state.alwaysAllowMusic);
  alwaysAllowRef.current = state.alwaysAllowMusic;

  const destVersionRef = useRef(state.destinationVersion);
  destVersionRef.current = state.destinationVersion;

  // Processed event ID set to guarantee idempotency across all events
  const processedEventIds = useRef<Set<string>>(new Set());

  // Grace period timer for partner disconnection
  const partnerDisconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Load persisted Always Allow preference ────────────────────
  useEffect(() => {
    AsyncStorage.getItem(ALWAYS_ALLOW_MUSIC_KEY)
      .then((val) => {
        if (val !== null) {
          dispatch({ type: 'SET_ALWAYS_ALLOW_MUSIC', payload: val === 'true' });
        }
      })
      .catch(() => {});
  }, []);

  // ── Monitor Network Status ────────────────────────────────────
  useEffect(() => {
    let wasOffline = false;
    const unsubscribe = NetInfo.addEventListener((netState) => {
      if (netState.isConnected === false) {
        wasOffline = true;
        notify({
          id: `net-offline-${Date.now()}`,
          type: 'network',
          priority: 'critical',
          title: 'Offline',
          message: 'Internet connection lost. Waiting to reconnect...',
        });
      } else if (wasOffline && netState.isConnected === true) {
        wasOffline = false;
        notify({
          id: `net-restored-${Date.now()}`,
          type: 'network',
          priority: 'normal',
          title: 'Online',
          message: 'Internet connection restored.',
          duration: 3000,
        });
      }
    });

    return () => unsubscribe();
  }, [notify]);

  // ── Anonymous Auth ────────────────────────────────────────────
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
          if (attempt < 3) {
            signingIn = false;
            await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
            return signInAnon(attempt + 1);
          }
          dispatch({ type: 'AUTH_READY', payload: null });
          return;
        }
        dispatch({
          type: 'AUTH_READY',
          payload: data.user ? { id: data.user.id, displayName: '' } : null,
        });
      } catch {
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

  // ── Configure Audio Session ───────────────────────────────────
  useEffect(() => {
    audioService.configureAudioSession().catch(console.warn);
  }, []);

  // ── Setup Realtime Channel ────────────────────────────────────
  const setupChannel = useCallback(
    (sessionId: string, userId: string) => {
      if (channelRef.current) {
        supabase.removeChannel(channelRef.current);
        channelRef.current = null;
      }

      const channel = supabase.channel(`session:${sessionId}`, {
        config: { broadcast: { self: false } },
      });

      // ── Helper: Check Idempotency ─────────────────────────────
      const isDuplicate = (eventId?: string) => {
        if (!eventId) return false;
        if (processedEventIds.current.has(eventId)) return true;
        processedEventIds.current.add(eventId);
        if (processedEventIds.current.size > 200) {
          const arr = Array.from(processedEventIds.current);
          processedEventIds.current = new Set(arr.slice(arr.length - 100));
        }
        return false;
      };

      // ── location_update ───────────────────────────────────────
      channel.on('broadcast', { event: 'location_update' }, ({ payload }) => {
        const { latitude: partLat, longitude: partLng } = payload as {
          userId: string;
          latitude: number;
          longitude: number;
          timestamp: number;
        };

        dispatch({
          type: 'SET_PARTNER_LOCATION',
          payload: { latitude: partLat, longitude: partLng },
        });

        const myLoc = myLocationRef.current;
        if (!myLoc) return;

        const proximity = calculateProximity(
          myLoc.latitude,
          myLoc.longitude,
          partLat,
          partLng
        );
        dispatch({ type: 'UPDATE_PARTNER_PROXIMITY', payload: proximity });

        // If partner had pending disconnect timer, cancel it
        if (partnerDisconnectTimerRef.current) {
          clearTimeout(partnerDisconnectTimerRef.current);
          partnerDisconnectTimerRef.current = null;
        }
      });

      // ── destination_set / destination_changed ─────────────────
      channel.on(
        'broadcast',
        { event: 'destination_set' },
        ({ payload }: { payload: any }) => {
          if (isDuplicate(payload.eventId)) return;
          if (payload.version && payload.version <= destVersionRef.current) return;

          const { destination, userName, sourceUserId } = payload;
          if (sourceUserId === userRef.current?.id) return;

          notify({
            id: payload.eventId || `dest-${Date.now()}`,
            type: 'destination',
            priority: 'normal',
            title: 'Destination Set',
            message: `${userName} set the destination to ${destination.name}`,
            actions: [
              {
                label: 'KEEP',
                style: 'primary',
                onPress: () => {
                  dispatch({
                    type: 'SET_MY_DESTINATION',
                    payload: { destination, version: payload.version },
                  });
                },
              },
              {
                label: 'CHANGE',
                style: 'default',
                onPress: () => {
                  openDestinationModal();
                },
              },
            ],
          });
        }
      );

      channel.on(
        'broadcast',
        { event: 'destination_changed' },
        ({ payload }: { payload: any }) => {
          if (isDuplicate(payload.eventId)) return;
          if (payload.version && payload.version <= destVersionRef.current) return;

          const { destination, userName, sourceUserId } = payload;
          if (sourceUserId === userRef.current?.id) return;

          notify({
            id: payload.eventId || `dest-chg-${Date.now()}`,
            type: 'destination',
            priority: 'normal',
            title: 'Destination Changed',
            message: `${userName} changed the destination to ${destination.name}`,
            actions: [
              {
                label: 'SYNC THEIRS',
                style: 'primary',
                onPress: () => {
                  dispatch({
                    type: 'SET_MY_DESTINATION',
                    payload: { destination, version: payload.version },
                  });
                },
              },
              {
                label: 'KEEP MINE',
                style: 'cancel',
                onPress: () => {},
              },
            ],
          });
        }
      );

      channel.on(
        'broadcast',
        { event: 'destination_cleared' },
        ({ payload }: { payload: any }) => {
          if (isDuplicate(payload.eventId)) return;
          const { userName, sourceUserId } = payload;
          if (sourceUserId === userRef.current?.id) return;

          notify({
            id: payload.eventId || `dest-clr-${Date.now()}`,
            type: 'destination',
            priority: 'normal',
            title: 'Destination Cleared',
            message: `${userName} cleared the destination`,
            actions: [
              {
                label: 'CLEAR MINE',
                style: 'destructive',
                onPress: () => {
                  dispatch({
                    type: 'SET_MY_DESTINATION',
                    payload: { destination: null },
                  });
                },
              },
              {
                label: 'KEEP MINE',
                style: 'cancel',
                onPress: () => {},
              },
            ],
          });
        }
      );

      // ── MUSIC HANDSHAKE PROTOCOL ──────────────────────────────
      // Step 1: Receiver receives music_invite from Sender
      channel.on(
        'broadcast',
        { event: 'music_invite' },
        async ({ payload }: { payload: any }) => {
          if (isDuplicate(payload.eventId)) return;
          const { eventId, song, userName, sourceUserId, positionMs } = payload;
          if (sourceUserId === userRef.current?.id) return;

          // Proactively start resolving audio in background
          let resolvedAudioUrl = '';
          const resolvePromise = authFetch(
            `/api/music/play/${encodeURIComponent(song.id)}`
          )
            .then(async (res) => {
              if (res.ok) {
                const data = (await res.json()) as { audioUrl: string };
                resolvedAudioUrl = data.audioUrl;
                await audioService.prepareAudio(resolvedAudioUrl);
              }
            })
            .catch(() => {});

          const executeAccept = async () => {
            dispatch({ type: 'SET_SYNC_STATUS', payload: 'syncing' });
            await resolvePromise;
            const songWithUrl: Song = { ...song, audioUrl: resolvedAudioUrl };
            dispatch({ type: 'SET_CURRENT_SONG', payload: songWithUrl });

            // Reply with music_ready
            channel
              .send({
                type: 'broadcast',
                event: 'music_ready',
                payload: {
                  eventId,
                  songId: song.id,
                  sourceUserId: userRef.current?.id,
                },
              })
              .catch(() => {});
          };

          // If receiver enabled "Always Allow", auto-accept immediately
          if (alwaysAllowRef.current) {
            await executeAccept();
            return;
          }

          // Otherwise show actionable notification
          notify({
            id: eventId,
            type: 'music',
            priority: 'high',
            title: 'Music Sync',
            message: `${userName} is playing ${song.title}`,
            duration: 8000,
            actions: [
              {
                label: 'SYNC',
                style: 'primary',
                onPress: () => {
                  executeAccept();
                },
              },
              {
                label: 'ALWAYS ALLOW',
                style: 'default',
                onPress: () => {
                  dispatch({ type: 'SET_ALWAYS_ALLOW_MUSIC', payload: true });
                  AsyncStorage.setItem(ALWAYS_ALLOW_MUSIC_KEY, 'true').catch(() => {});
                  executeAccept();
                },
              },
              {
                label: 'DISMISS',
                style: 'cancel',
                onPress: () => {},
              },
            ],
          });
        }
      );

      // Step 2: Sender receives music_ready from Receiver
      channel.on(
        'broadcast',
        { event: 'music_ready' },
        async ({ payload }: { payload: any }) => {
          const { eventId, songId } = payload;
          const currentSong = musicRef.current.currentSong;
          if (!currentSong || currentSong.id !== songId) return;

          // Prepare synchronized future start timestamp
          const startDelay = 350; // ms in the future
          const startAt = Date.now() + startDelay;
          const currentPos = await audioService.getPosition();
          const targetPositionMs = currentPos + startDelay;

          channel
            .send({
              type: 'broadcast',
              event: 'music_start_at',
              payload: {
                eventId,
                songId,
                targetPositionMs,
                startAt,
              },
            })
            .catch(() => {});

          dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
        }
      );

      // Step 3: Receiver receives music_start_at from Sender
      channel.on(
        'broadcast',
        { event: 'music_start_at' },
        ({ payload }: { payload: any }) => {
          const { startAt, targetPositionMs } = payload;
          const delay = Math.max(0, startAt - Date.now());

          setTimeout(async () => {
            await audioService.playPreparedAudio(targetPositionMs);
            dispatch({ type: 'SET_PLAYING', payload: true });
            dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
          }, delay);
        }
      );

      // ── music_tick ────────────────────────────────────────────
      channel.on('broadcast', { event: 'music_tick' }, ({ payload }) => {
        const p = payload as { songId: string; positionMs: number };
        if (
          musicRef.current.currentSong?.id !== p.songId ||
          !musicRef.current.isPlaying
        )
          return;

        const networkCompensation = 200;
        const target = p.positionMs + networkCompensation;
        const local = musicRef.current.positionMs;
        const drift = Math.abs(target - local);

        // Correct only meaningful drift (> 900ms) to avoid audio stutter
        if (drift > 900) {
          audioService.seekAudio(target).catch(console.warn);
          dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: target } });
        }
      });

      // ── music_pause ───────────────────────────────────────────
      channel.on('broadcast', { event: 'music_pause' }, ({ payload }) => {
        const { positionMs } = payload as { positionMs: number };
        audioService.pauseAudio().catch(console.warn);
        dispatch({ type: 'SET_PLAYING', payload: false });
        dispatch({ type: 'UPDATE_POSITION', payload: { positionMs } });
      });

      // ── music_seek ────────────────────────────────────────────
      channel.on('broadcast', { event: 'music_seek' }, ({ payload }) => {
        const { positionMs } = payload as { positionMs: number };
        audioService.seekAudio(positionMs).catch(console.warn);
        dispatch({ type: 'UPDATE_POSITION', payload: { positionMs } });
      });

      // ── Vibe sent ─────────────────────────────────────────────
      channel.on('broadcast', { event: 'vibe_sent' }, ({ payload }) => {
        const { vibeEmoji, userName } = payload as {
          vibeEmoji: string;
          userName: string;
        };
        dispatch({
          type: 'SET_LAST_VIBE',
          payload: {
            id: `vibe-${Date.now()}`,
            type: 'vibe',
            emoji: vibeEmoji,
            fromName: userName,
          },
        });
      });

      // ── Quick message ─────────────────────────────────────────
      channel.on('broadcast', { event: 'quick_message' }, ({ payload }) => {
        const { message, userName } = payload as {
          message: string;
          userName: string;
        };
        dispatch({
          type: 'SET_LAST_VIBE',
          payload: {
            id: `msg-${Date.now()}`,
            type: 'message',
            message,
            fromName: userName,
          },
        });
      });

      // ── Authoritative Session Reconciliation ──────────────────
      const reconcileSession = async () => {
        if (channelRef.current !== channel) return;
        try {
          const res = await authFetch(`/api/sessions/${sessionId}`);
          if (channelRef.current !== channel || !res.ok) return;
          const serverSession = (await res.json()) as {
            id: string;
            code: string;
            status: 'waiting' | 'active' | 'ended';
            creatorId: string;
            partnerId: string | null;
            creatorName: string;
            partnerName: string | null;
          };

          if (channelRef.current !== channel) return;

          if (serverSession.status === 'ended') {
            notify({
              id: `drive-ended-${Date.now()}`,
              type: 'session',
              priority: 'critical',
              title: 'Drive Ended',
              message: 'Your partner ended the driving session.',
              duration: 5000,
            });
            locationService.stopLocationTracking();
            audioService.unloadAudio();
            if (channelRef.current) {
              supabase.removeChannel(channelRef.current);
              channelRef.current = null;
            }
            dispatch({ type: 'CLEAR_SESSION' });
            return;
          }

          const isCreator = serverSession.creatorId === userId;
          const partnerId = isCreator ? serverSession.partnerId : serverSession.creatorId;
          const partnerName = isCreator
            ? (serverSession.partnerName ?? 'Driver')
            : serverSession.creatorName;

          if (partnerId && serverSession.status === 'active') {
            dispatch({
              type: 'PARTNER_CONNECTED',
              payload: {
                id: partnerId,
                displayName: partnerName,
              },
            });
            if (channelRef.current) {
              locationService.startLocationTracking(sessionId, userId, channelRef.current);
            }
          }
        } catch (err) {
          console.warn('[session-reconciliation] error:', err);
        }
      };

      // ── Sessions DB changes (partner joined / session ended) ──
      channel.on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'sessions',
          filter: `id=eq.${sessionId}`,
        },
        async (payload) => {
          if (channelRef.current !== channel) return;
          const newRec = payload.new as {
            partner_id: string | null;
            status: 'waiting' | 'active' | 'ended';
          };
          const oldRec = payload.old as { partner_id: string | null };

          if (newRec.status === 'ended') {
            notify({
              id: `drive-ended-${Date.now()}`,
              type: 'session',
              priority: 'critical',
              title: 'Drive Ended',
              message: 'Your partner ended the driving session.',
              duration: 5000,
            });
            locationService.stopLocationTracking();
            audioService.unloadAudio();
            if (channelRef.current) {
              supabase.removeChannel(channelRef.current);
              channelRef.current = null;
            }
            dispatch({ type: 'CLEAR_SESSION' });
            return;
          }

          // Authoritatively reconcile on partner connect or status update
          if (newRec.partner_id && (!oldRec?.partner_id || newRec.partner_id !== oldRec?.partner_id)) {
            await reconcileSession();
            notify({
              id: `partner-joined-${Date.now()}`,
              type: 'session',
              priority: 'high',
              title: 'Partner Connected',
              message: 'Your partner joined your drive!',
              duration: 4000,
            });
          }
        }
      );

      // ── Realtime presence / connection monitoring ─────────────
      channel.subscribe((status) => {
        if (channelRef.current !== channel) return;

        if (status === 'SUBSCRIBED') {
          // Immediately perform authoritative reconciliation to avoid missing any race
          reconcileSession().catch(console.warn);
        }

        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          notify({
            id: 'channel-reconnecting',
            type: 'network',
            priority: 'normal',
            title: 'Realtime Reconnecting',
            message: 'Reconnecting to live session...',
            duration: 3500,
          });
        }
      });

      channelRef.current = channel;
      return channel;
    },
    [notify, openDestinationModal]
  );

  // ── Sync Playback Tick (every 3s when playing) ────────────────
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

  // ── Cleanup Channel and Timers on Provider Unmount ────────────
  useEffect(() => {
    return () => {
      if (channelRef.current) {
        supabase.removeChannel(channelRef.current);
        channelRef.current = null;
      }
      if (partnerDisconnectTimerRef.current) {
        clearTimeout(partnerDisconnectTimerRef.current);
        partnerDisconnectTimerRef.current = null;
      }
    };
  }, []);

  return (
    <AppStateContext.Provider value={state}>
      <AppDispatchContext.Provider value={dispatch}>
        <AppChannelContext.Provider value={channelRef}>
          <SetupChannelContext.Provider value={setupChannel}>
            <OpenDestinationModalContext.Provider value={openDestinationModal}>
              {children}
            </OpenDestinationModalContext.Provider>
          </SetupChannelContext.Provider>
        </AppChannelContext.Provider>
      </AppDispatchContext.Provider>
    </AppStateContext.Provider>
  );
}

// ─── Broadcast Helpers ────────────────────────────────────────────────────────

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

export function broadcastDestinationSet(
  channel: RealtimeChannel,
  destination: DestinationData,
  userName: string,
  userId: string
): void {
  channel.send({
    type: 'broadcast',
    event: 'destination_set',
    payload: {
      eventId: `dest-set-${Date.now()}`,
      destination,
      userName,
      sourceUserId: userId,
      version: Date.now(),
    },
  });
}

export function broadcastDestinationChange(
  channel: RealtimeChannel,
  destination: DestinationData,
  userName: string,
  userId: string
): void {
  channel.send({
    type: 'broadcast',
    event: 'destination_changed',
    payload: {
      eventId: `dest-chg-${Date.now()}`,
      destination,
      userName,
      sourceUserId: userId,
      version: Date.now(),
    },
  });
}

export function broadcastDestinationClear(
  channel: RealtimeChannel,
  userName: string,
  userId: string
): void {
  channel.send({
    type: 'broadcast',
    event: 'destination_cleared',
    payload: {
      eventId: `dest-clr-${Date.now()}`,
      userName,
      sourceUserId: userId,
      version: Date.now(),
    },
  });
}

export function broadcastMusicInvite(
  channel: RealtimeChannel,
  song: Song,
  positionMs: number,
  userName: string,
  userId: string
): string {
  const eventId = `music-inv-${Date.now()}`;
  channel.send({
    type: 'broadcast',
    event: 'music_invite',
    payload: {
      eventId,
      song,
      positionMs,
      userName,
      sourceUserId: userId,
      sentAt: Date.now(),
    },
  });
  return eventId;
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

export function broadcastMusicSeek(
  channel: RealtimeChannel,
  positionMs: number
): void {
  channel.send({
    type: 'broadcast',
    event: 'music_seek',
    payload: { positionMs },
  });
}

export function broadcastMusicPlay(
  channel: RealtimeChannel,
  song: Song,
  positionMs: number,
  userName: string,
  userId?: string
): void {
  broadcastMusicInvite(channel, song, positionMs, userName, userId || '');
}
