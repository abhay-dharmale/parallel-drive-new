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
import {
  calculateProximity,
  ProximityResult,
} from '../utils/proximity';
import * as locationService from '../services/locationService';
import * as audioService from '../services/audioPlayerService';
import { playVibeSound, categorizeVibe } from '../services/soundService';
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

export type ProximityData = ProximityResult;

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
    activatedAt?: string | null;
    leaseExpiresAt?: string | null;
    maxExpiresAt?: string | null;
    scheduledEndAt?: string | null;
    checkinId?: string | null;
    terminationReason?: string | null;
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
    syncStatus: 'idle' | 'syncing' | 'synced' | 'error';
    playbackState: 'idle' | 'loading' | 'ready' | 'playing' | 'paused' | 'error';
    tickAuthorityUserId: string | null;
    activeEventId: string | null;
    partnerSyncRequest: { song: Song; fromName: string; positionMs: number } | null;
  };
  lastVibe: VibeItem | null;
}

// ─── Actions ──────────────────────────────────────────────────────────────────

export type AppAction =
  | { type: 'AUTH_READY'; payload: { id: string; displayName: string } | null }
  | { type: 'SET_USER'; payload: { id: string; displayName: string } }
  | { type: 'SET_SESSION'; payload: AppState['session'] }
  | {
      type: 'UPDATE_SESSION_LIFECYCLE';
      payload: Partial<NonNullable<AppState['session']>>;
    }
  | { type: 'CLEAR_SESSION' }
  | { type: 'SET_PARTNER'; payload: AppState['partner'] }
  | { type: 'PARTNER_CONNECTED'; payload: { id: string; displayName: string } }
  | { type: 'PARTNER_DISCONNECTED' }
  | { type: 'UPDATE_PARTNER_PROXIMITY'; payload: ProximityData }
  | { type: 'SET_PARTNER_LOCATION'; payload: { latitude: number; longitude: number } }
  | { type: 'SET_MY_LOCATION'; payload: { latitude: number; longitude: number } }
  | {
      type: 'SET_MY_DESTINATION';
      payload:
        | DestinationData
        | null
        | { destination: DestinationData | null; version?: number };
    }
  | { type: 'SET_ALWAYS_ALLOW_MUSIC'; payload: boolean }
  | { type: 'SET_CURRENT_SONG'; payload: Song | null }
  | { type: 'SET_PLAYBACK_STATE'; payload: AppState['music']['playbackState'] }
  | { type: 'SET_TICK_AUTHORITY'; payload: string | null }
  | { type: 'SET_ACTIVE_EVENT_ID'; payload: string | null }
  | { type: 'SET_AUDIO_URL'; payload: { songId: string; audioUrl: string } }
  | { type: 'SET_PLAYING'; payload: boolean }
  | { type: 'UPDATE_POSITION'; payload: { positionMs: number; durationMs?: number } }
  | { type: 'SET_SYNC_STATUS'; payload: 'idle' | 'syncing' | 'synced' | 'error' }
  | { type: 'SET_PARTNER_SYNC_REQUEST'; payload: AppState['music']['partnerSyncRequest'] }
  | { type: 'SET_LAST_VIBE'; payload: VibeItem | null };

// ─── Initial State ────────────────────────────────────────────────────────────

const initialMusic: AppState['music'] = {
  currentSong: null,
  isPlaying: false,
  positionMs: 0,
  durationMs: 0,
  syncStatus: 'idle',
  playbackState: 'idle',
  tickAuthorityUserId: null,
  activeEventId: null,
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
  alwaysAllowMusic: true,
  music: initialMusic,
  lastVibe: null,
};

// ─── Storage Keys ─────────────────────────────────────────────────────────────

export const ALWAYS_ALLOW_MUSIC_KEY = '@parallel_drive_always_allow_music';

// ─── Reducer ──────────────────────────────────────────────────────────────────

function reducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'AUTH_READY':
      return { ...state, authReady: true, user: action.payload };

    case 'SET_USER':
      return { ...state, user: action.payload };

    case 'SET_SESSION':
      return { ...state, session: action.payload };

    case 'UPDATE_SESSION_LIFECYCLE':
      if (!state.session) return state;
      return {
        ...state,
        session: {
          ...state.session,
          ...action.payload,
        },
      };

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
      if (
        action.payload &&
        typeof action.payload === 'object' &&
        'destination' in action.payload
      ) {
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
          // DO NOT auto-set isPlaying to true here!
          isPlaying: false,
          positionMs: 0,
          durationMs: 0,
          partnerSyncRequest: null,
          playbackState: action.payload ? 'loading' : 'idle',
        },
      };

    case 'SET_PLAYBACK_STATE':
      return {
        ...state,
        music: { ...state.music, playbackState: action.payload },
      };

    case 'SET_TICK_AUTHORITY':
      return {
        ...state,
        music: { ...state.music, tickAuthorityUserId: action.payload },
      };

    case 'SET_ACTIVE_EVENT_ID':
      return {
        ...state,
        music: { ...state.music, activeEventId: action.payload },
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
      return {
        ...state,
        music: {
          ...state.music,
          isPlaying: action.payload,
          playbackState: action.payload ? 'playing' : 'paused',
        },
      };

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
const AppChannelContext = createContext<RealtimeChannel | null>(null);
const SetupChannelContext = createContext<
  (sessionId: string, userId: string) => RealtimeChannel | null
>(() => null);
const OpenDestinationModalContext = createContext<() => void>(() => {});

// ─── Provider Component ───────────────────────────────────────────────────────

export function AppProvider({ children }: { children: ReactNode }): React.ReactElement {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [activeChannel, setActiveChannel] = useState<RealtimeChannel | null>(null);
  const channelRef = useRef<RealtimeChannel | null>(null);
  const { notify } = useNotification();

  // Handshake and playback refs
  const pendingInviteRef = useRef<string | null>(null);
  const scheduledStartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // AppState mirror refs for stale-free asynchronous event handlers
  const userRef = useRef(state.user);
  userRef.current = state.user;
  const partnerRef = useRef(state.partner);
  partnerRef.current = state.partner;
  const musicRef = useRef(state.music);
  musicRef.current = state.music;
  const myLocationRef = useRef(state.myLocation);
  myLocationRef.current = state.myLocation;
  const myDestinationRef = useRef(state.myDestination);
  myDestinationRef.current = state.myDestination;
  const partnerDisconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alwaysAllowRef = useRef(state.alwaysAllowMusic);
  alwaysAllowRef.current = state.alwaysAllowMusic;
  const destVersionRef = useRef(state.destinationVersion);
  destVersionRef.current = state.destinationVersion;

  // Processed event ID deduplication set
  const processedEventIds = useRef<Set<string>>(new Set());
  // Deduplicate partner-joined notifications across recurring session row updates/reconnects.
  const partnerJoinNotificationKeysRef = useRef<Set<string>>(new Set());

  const [destModalOpenFn, setDestModalOpenFn] = useState<(() => void) | null>(null);
  const openDestinationModal = useCallback(() => {
    destModalOpenFn?.();
  }, [destModalOpenFn]);

  // ── Load persisted Always Allow preference ────────────────────
  useEffect(() => {
    AsyncStorage.getItem(ALWAYS_ALLOW_MUSIC_KEY)
      .then((val) => {
        if (val !== null) {
          dispatch({ type: 'SET_ALWAYS_ALLOW_MUSIC', payload: val === 'true' });
        } else {
          dispatch({ type: 'SET_ALWAYS_ALLOW_MUSIC', payload: true });
          AsyncStorage.setItem(ALWAYS_ALLOW_MUSIC_KEY, 'true').catch(() => {});
        }
      })
      .catch(() => {});
  }, []);

  // ── Network Quality / Offline Detection ───────────────────────
  useEffect(() => {
    let wasOffline = false;

    const unsubscribe = NetInfo.addEventListener((netState) => {
      if (!wasOffline && netState.isConnected === false) {
        wasOffline = true;
        notify({
          id: `net-offline-${Date.now()}`,
          type: 'network',
          priority: 'high',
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
        setActiveChannel(null);
      }

      // Cancel any pending start timers on channel reset
      if (scheduledStartTimerRef.current) {
        clearTimeout(scheduledStartTimerRef.current);
        scheduledStartTimerRef.current = null;
      }
      pendingInviteRef.current = null;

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

      // ── location_update (strictly validated) ──────────────────
      channel.on('broadcast', { event: 'location_update' }, ({ payload }) => {
        if (!payload || typeof payload !== 'object') return;
        const {
          userId: senderUserId,
          latitude: partLat,
          longitude: partLng,
        } = payload as {
          userId?: string;
          latitude?: number;
          longitude?: number;
          timestamp?: number;
        };

        // Coordinates must be finite and within legal bounds
        if (
          typeof partLat !== 'number' ||
          typeof partLng !== 'number' ||
          !isFinite(partLat) ||
          !isFinite(partLng) ||
          partLat < -90 ||
          partLat > 90 ||
          partLng < -180 ||
          partLng > 180 ||
          senderUserId === userRef.current?.id
        ) {
          return;
        }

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
          console.log('[destination_set] broadcast received on channel:', payload);
          if (!payload || isDuplicate(payload.eventId)) return;
          if (payload.version && payload.version <= destVersionRef.current) return;

          const { destination, userName, sourceUserId } = payload;
          if (sourceUserId === userRef.current?.id || !destination) return;

          if (!myDestinationRef.current) {
            dispatch({
              type: 'SET_MY_DESTINATION',
              payload: { destination, version: payload.version },
            });
            notify({
              id: payload.eventId || `dest-${Date.now()}`,
              type: 'destination',
              priority: 'normal',
              title: 'Destination Set',
              message: `${userName} set the destination to ${destination.name}`,
              duration: 4000,
            });
            return;
          }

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
          if (!payload || isDuplicate(payload.eventId)) return;
          if (payload.version && payload.version <= destVersionRef.current) return;

          const { destination, userName, sourceUserId } = payload;
          if (sourceUserId === userRef.current?.id || !destination) return;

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
          if (!payload || isDuplicate(payload.eventId)) return;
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

      // ── STRICT MUSIC HANDSHAKE PROTOCOL ───────────────────────
      // Step 1: Receiver receives music_invite from Sender
      channel.on(
        'broadcast',
        { event: 'music_invite' },
        async ({ payload }: { payload: any }) => {
          if (!payload || isDuplicate(payload.eventId)) return;
          const { eventId, song, userName, sourceUserId, audioUrl: suppliedUrl } = payload;
          if (sourceUserId === userRef.current?.id || !song || !song.id) return;

          // Invalidate any older scheduled start or preload timers
          if (scheduledStartTimerRef.current) {
            clearTimeout(scheduledStartTimerRef.current);
            scheduledStartTimerRef.current = null;
          }
          pendingInviteRef.current = eventId;

          const executeAccept = async () => {
            if (pendingInviteRef.current !== eventId) return;

            dispatch({ type: 'SET_SYNC_STATUS', payload: 'syncing' });
            dispatch({ type: 'SET_PLAYBACK_STATE', payload: 'loading' });

            // The receiving device must subscribe to native playback status too.
            // Without this callback, position may arrive via music_tick but duration stays 0:00.
            const onReceiverPlaybackStatus: audioService.StatusCallback = (status) => {
              if (!status.isLoaded) return;
              if (musicRef.current.currentSong?.id !== song.id) return;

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
            };

            let resolvedAudioUrl = suppliedUrl || song.audioUrl || '';
            let loaded = false;

            // STAGE 1: Try supplied stream URL first
            if (resolvedAudioUrl) {
              loaded = await audioService.prepareAudio(song.id, resolvedAudioUrl, onReceiverPlaybackStatus);
              if (!loaded) {
                console.warn('[music] Supplied stream URL failed or expired, requesting fresh URL with forceRefresh=true');
                resolvedAudioUrl = '';
              }
            }

            // STAGE 2: If stage 1 failed or empty, request 1 fresh URL from backend
            if (!loaded) {
              if (pendingInviteRef.current !== eventId) return;
              try {
                const res = await authFetch(
                  `/api/music/play/${encodeURIComponent(song.id)}?forceRefresh=true`
                );
                if (!res.ok) {
                  if (res.status === 429) {
                    throw new Error('Rate limit reached. Please wait a moment.');
                  }
                  throw new Error(`Audio resolution failed (${res.status})`);
                }
                const data = (await res.json()) as { audioUrl: string };
                if (!data.audioUrl) throw new Error('No audio URL returned');
                resolvedAudioUrl = data.audioUrl;
              } catch (err: any) {
                console.warn('[music] Fresh audio resolution failed:', err);
                if (pendingInviteRef.current !== eventId) return;
                pendingInviteRef.current = null;
                dispatch({ type: 'SET_PLAYBACK_STATE', payload: 'error' });
                dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
                notify({
                  id: `sync-err-${Date.now()}`,
                  type: 'music',
                  priority: 'high',
                  title: 'Playback Error',
                  message: err?.message || `Could not load audio for ${song.title}`,
                  duration: 6000,
                  actions: [
                    {
                      label: 'RETRY',
                      style: 'primary',
                      onPress: () => {
                        pendingInviteRef.current = eventId;
                        executeAccept();
                      },
                    },
                    {
                      label: 'CANCEL',
                      style: 'cancel',
                      onPress: () => {},
                    },
                  ],
                });
                return;
              }

              if (pendingInviteRef.current !== eventId) return;

              // STAGE 3: Try preparing with the fresh URL
              loaded = await audioService.prepareAudio(song.id, resolvedAudioUrl, onReceiverPlaybackStatus);
              if (!loaded) {
                console.warn('[music] Audio preparation failed on fresh URL retry for song:', song.id);
                if (pendingInviteRef.current !== eventId) return;
                pendingInviteRef.current = null;
                dispatch({ type: 'SET_PLAYBACK_STATE', payload: 'error' });
                dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
                notify({
                  id: `sync-err-${Date.now()}`,
                  type: 'music',
                  priority: 'high',
                  title: 'Playback Error',
                  message: `Could not load audio for ${song.title}`,
                  duration: 6000,
                  actions: [
                    {
                      label: 'RETRY',
                      style: 'primary',
                      onPress: () => {
                        pendingInviteRef.current = eventId;
                        executeAccept();
                      },
                    },
                    {
                      label: 'CANCEL',
                      style: 'cancel',
                      onPress: () => {},
                    },
                  ],
                });
                return;
              }
            }

            if (pendingInviteRef.current !== eventId) return;

            const songWithUrl: Song = { ...song, audioUrl: resolvedAudioUrl };
            dispatch({ type: 'SET_CURRENT_SONG', payload: songWithUrl });
            dispatch({ type: 'SET_PLAYBACK_STATE', payload: 'ready' });

            // Reply with music_ready
            channel
              .send({
                type: 'broadcast',
                event: 'music_ready',
                payload: {
                  eventId,
                  songId: song.id,
                  receiverUserId: userRef.current?.id,
                },
              })
              .catch(() => {});
          };

          // If Always Allow enabled, auto-accept immediately and notify user
          if (alwaysAllowRef.current) {
            notify({
              id: `sync-notice-${eventId}`,
              type: 'music',
              priority: 'high',
              title: 'Music Synced',
              message: `${userName} is playing ${song.title}`,
              duration: 4000,
            });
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
            duration: 9000,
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
                onPress: () => {
                  if (pendingInviteRef.current === eventId) {
                    pendingInviteRef.current = null;
                  }
                },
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
          if (!payload) return;
          const { eventId, songId } = payload;
          const currentSong = musicRef.current.currentSong;

          // Strict identity verification: event ID and song ID must match active state
          if (
            !currentSong ||
            !songId ||
            currentSong.id !== songId ||
            !eventId ||
            musicRef.current.activeEventId !== eventId
          ) {
            console.warn(
              '[music_ready] Rejected: mismatched eventId or songId (expected event:',
              musicRef.current.activeEventId,
              'got:',
              eventId,
              'expected song:',
              currentSong?.id,
              'got:',
              songId,
              ')'
            );
            return;
          }

          // Prepare synchronized future timestamp
          const startDelay = 200; // ms transmission & buffer delay
          const startAt = Date.now() + startDelay;
          const currentPos = await audioService.getPosition();
          const targetPositionMs = currentPos + startDelay;

          // Assign tick authority to sender
          dispatch({ type: 'SET_TICK_AUTHORITY', payload: userRef.current?.id ?? null });

          channel
            .send({
              type: 'broadcast',
              event: 'music_start_at',
              payload: {
                eventId,
                songId,
                targetPositionMs,
                startAt,
                authorityUserId: userRef.current?.id,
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
          if (!payload) return;
          const { eventId, songId, startAt, targetPositionMs, authorityUserId } = payload;

          if (!eventId || !songId || !authorityUserId) {
            return;
          }

          if (pendingInviteRef.current && pendingInviteRef.current !== eventId) {
            return;
          }
          if (musicRef.current.currentSong?.id !== songId) {
            return;
          }

          // Check that native track is confirmed ready for this exact song
          const activeTrack = audioService.getActiveTrack();
          if (!activeTrack || activeTrack.songId !== songId || activeTrack.status === 'error') {
            console.warn('[music_start_at] Rejected: native track not confirmed ready for songId:', songId);
            return;
          }

          if (scheduledStartTimerRef.current) {
            clearTimeout(scheduledStartTimerRef.current);
            scheduledStartTimerRef.current = null;
          }

          const delay = Math.max(0, startAt - Date.now());

          scheduledStartTimerRef.current = setTimeout(async () => {
            scheduledStartTimerRef.current = null;

            if (pendingInviteRef.current && pendingInviteRef.current !== eventId) {
              return;
            }
            if (musicRef.current.currentSong?.id !== songId) {
              return;
            }

            // Verify native track identity still matches at the moment timer fires
            const trackAtStart = audioService.getActiveTrack();
            if (!trackAtStart || trackAtStart.songId !== songId || trackAtStart.status === 'error') {
              console.warn('[music_start_at] Rejected timer start: native track mismatch at trigger time');
              return;
            }

            const started = await audioService.playPreparedAudio(
              songId,
              targetPositionMs
            );
            if (started) {
              dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
              dispatch({ type: 'SET_TICK_AUTHORITY', payload: authorityUserId });
              dispatch({ type: 'SET_PLAYING', payload: true });
              dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
              pendingInviteRef.current = null;
            }
          }, delay);
        }
      );

      // ── music_tick (authoritative only; receiver never echos back) ─
      channel.on('broadcast', { event: 'music_tick' }, async ({ payload }) => {
        if (!payload) return;
        const p = payload as {
          songId: string;
          authorityUserId: string;
          positionMs: number;
          eventId?: string;
        };

        const activeEventId = musicRef.current.activeEventId;
        const tickAuthority = musicRef.current.tickAuthorityUserId;
        const currentSong = musicRef.current.currentSong;

        // 1. Strict identity validation: require matching active event ID, current song ID, and established authority
        if (
          !p.eventId ||
          !activeEventId ||
          p.eventId !== activeEventId ||
          !p.songId ||
          !currentSong ||
          p.songId !== currentSong.id ||
          !p.authorityUserId ||
          !tickAuthority ||
          p.authorityUserId !== tickAuthority ||
          p.authorityUserId === userRef.current?.id ||
          typeof p.positionMs !== 'number' ||
          !isFinite(p.positionMs) ||
          p.positionMs < 0 ||
          !musicRef.current.isPlaying
        ) {
          return;
        }

        // 2. Strict native player check: active track must exist and match p.songId
        const activeTrack = audioService.getActiveTrack();
        if (!activeTrack || activeTrack.songId !== p.songId) {
          return;
        }

        const networkCompensation = 150;
        const target = p.positionMs + networkCompensation;
        const currentLocalPos = await audioService.getPosition();
        const drift = Math.abs(target - currentLocalPos);

        // Correct only meaningful drift (> 1000ms) to prevent audible stutter
        if (drift > 1000) {
          await audioService.seekAudio(target);
          dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: target } });
        }
      });

      // ── music_pause ───────────────────────────────────────────
      channel.on('broadcast', { event: 'music_pause' }, ({ payload }) => {
        if (!payload) return;
        const p = payload as {
          positionMs?: number;
          userName?: string;
          songId: string;
          authorityUserId?: string;
          requestingUserId: string;
          eventId?: string;
        };

        if (!p.songId || !p.requestingUserId) return;
        const expectedPartnerId = partnerRef.current?.id;
        if (
          p.requestingUserId === userRef.current?.id ||
          !expectedPartnerId ||
          p.requestingUserId !== expectedPartnerId
        ) {
          return;
        }

        const currentSong = musicRef.current.currentSong;
        if (!currentSong || p.songId !== currentSong.id) {
          return;
        }

        const activeTrack = audioService.getActiveTrack();
        if (!activeTrack || activeTrack.songId !== p.songId) {
          return;
        }

        const validPos =
          typeof p.positionMs === 'number' && isFinite(p.positionMs) && p.positionMs >= 0
            ? p.positionMs
            : undefined;

        audioService.pauseAudio().catch(console.warn);
        dispatch({ type: 'SET_PLAYING', payload: false });
        if (validPos !== undefined) {
          dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: validPos } });
        }
      });

      // ── music_resume ──────────────────────────────────────────
      channel.on('broadcast', { event: 'music_resume' }, async ({ payload }) => {
        if (!payload) return;
        const p = payload as {
          positionMs?: number;
          userName?: string;
          songId: string;
          authorityUserId?: string;
          requestingUserId: string;
          eventId?: string;
        };

        if (!p.songId || !p.requestingUserId) return;
        const expectedPartnerId = partnerRef.current?.id;
        if (
          p.requestingUserId === userRef.current?.id ||
          !expectedPartnerId ||
          p.requestingUserId !== expectedPartnerId
        ) {
          return;
        }

        const currentSong = musicRef.current.currentSong;
        if (!currentSong || p.songId !== currentSong.id) {
          return;
        }

        const activeTrack = audioService.getActiveTrack();
        if (activeTrack && activeTrack.songId === p.songId && activeTrack.status !== 'error') {
          if (typeof p.positionMs === 'number' && isFinite(p.positionMs) && p.positionMs >= 0) {
            const currentPos = await audioService.getPosition();
            if (Math.abs(currentPos - p.positionMs) > 600) {
              await audioService.seekAudio(p.positionMs);
            }
            dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: p.positionMs } });
          }
          await audioService.resumeAudio();
          dispatch({ type: 'SET_PLAYING', payload: true });
          dispatch({ type: 'SET_TICK_AUTHORITY', payload: p.authorityUserId || p.requestingUserId });
          if (p.eventId) {
            dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: p.eventId });
          }
          dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
        } else if (currentSong.audioUrl) {
          await audioService.prepareAudio(currentSong.id, currentSong.audioUrl);
          await audioService.playPreparedAudio(currentSong.id, p.positionMs ?? 0);
          dispatch({ type: 'SET_PLAYING', payload: true });
          dispatch({ type: 'SET_TICK_AUTHORITY', payload: p.authorityUserId || p.requestingUserId });
          if (p.eventId) {
            dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: p.eventId });
          }
          dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
        }
      });

      // ── music_seek ────────────────────────────────────────────
      channel.on('broadcast', { event: 'music_seek' }, async ({ payload }) => {
        if (!payload) return;
        const p = payload as {
          positionMs: number;
          songId: string;
          authorityUserId?: string;
          requestingUserId: string;
          eventId?: string;
        };

        if (!p.songId || !p.requestingUserId) return;
        const expectedPartnerId = partnerRef.current?.id;
        if (
          p.requestingUserId === userRef.current?.id ||
          !expectedPartnerId ||
          p.requestingUserId !== expectedPartnerId
        ) {
          return;
        }

        if (typeof p.positionMs !== 'number' || !isFinite(p.positionMs) || p.positionMs < 0) {
          return;
        }

        const currentSong = musicRef.current.currentSong;
        if (!currentSong || p.songId !== currentSong.id) {
          return;
        }

        const nativeTrack = audioService.getActiveTrack();
        if (!nativeTrack || nativeTrack.songId !== p.songId) {
          return;
        }

        try {
          await audioService.seekAudio(p.positionMs);
          dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: p.positionMs } });
          if (p.authorityUserId) {
            dispatch({ type: 'SET_TICK_AUTHORITY', payload: p.authorityUserId });
          }
        } catch (err) {
          console.warn('[music_seek] seekAudio error:', err);
        }
      });

      // ── Vibe sent ─────────────────────────────────────────────
      channel.on('broadcast', { event: 'vibe_sent' }, ({ payload }) => {
        const { vibeEmoji, userName } = payload as {
          vibeEmoji: string;
          userName: string;
        };
        playVibeSound(categorizeVibe(vibeEmoji));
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
        playVibeSound(categorizeVibe(undefined, message));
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

      // ── Session Decision (continuation / termination broadcast) ──
      channel.on('broadcast', { event: 'session_decision' }, ({ payload }) => {
        if (!payload) return;
        const { action, leaseExpiresAt, maxExpiresAt, scheduledEndAt, checkinId, userName } = payload as {
          action: string;
          leaseExpiresAt?: string;
          maxExpiresAt?: string;
          scheduledEndAt?: string | null;
          checkinId?: string;
          userName?: string;
        };

        if (action === 'end_now') {
          notify({
            id: `session-ended-${Date.now()}`,
            type: 'session',
            priority: 'critical',
            title: 'Drive Ended',
            message: `${userName || 'Your partner'} ended the driving session.`,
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

        dispatch({
          type: 'UPDATE_SESSION_LIFECYCLE',
          payload: {
            leaseExpiresAt,
            maxExpiresAt,
            scheduledEndAt,
            checkinId,
          },
        });

        notify({
          id: `session-decision-${Date.now()}`,
          type: 'session',
          priority: 'normal',
          title: 'Session Updated',
          message:
            action === 'keep_6h'
              ? `${userName || 'Partner'} extended the drive for 6 hours.`
              : `${userName || 'Partner'} set the drive to end in ${action === 'end_1h' ? '1 hour' : '2 hours'}.`,
          duration: 4000,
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
            activatedAt?: string;
            leaseExpiresAt?: string;
            maxExpiresAt?: string;
            scheduledEndAt?: string | null;
            checkinId?: string;
            terminationReason?: string;
          };

          if (channelRef.current !== channel) return;

          if (serverSession.status === 'ended') {
            notify({
              id: `drive-ended-${Date.now()}`,
              type: 'session',
              priority: 'critical',
              title: 'Drive Ended',
              message: serverSession.terminationReason === 'max_duration_reached'
                ? 'Maximum 24-hour drive limit reached.'
                : serverSession.terminationReason === 'waiting_timeout'
                ? 'Session expired — 30 min waiting limit.'
                : 'Your partner ended the driving session.',
              duration: 5000,
            });
            locationService.stopLocationTracking();
            audioService.unloadAudio();
            if (channelRef.current) {
              supabase.removeChannel(channelRef.current);
              channelRef.current = null;
              setActiveChannel(null);
            }
            dispatch({ type: 'CLEAR_SESSION' });
            return;
          }

          if (serverSession.leaseExpiresAt) {
            dispatch({
              type: 'UPDATE_SESSION_LIFECYCLE',
              payload: {
                activatedAt: serverSession.activatedAt,
                leaseExpiresAt: serverSession.leaseExpiresAt,
                maxExpiresAt: serverSession.maxExpiresAt,
                scheduledEndAt: serverSession.scheduledEndAt,
                checkinId: serverSession.checkinId,
                terminationReason: serverSession.terminationReason,
              },
            });
          }

          const isCreator = serverSession.creatorId === userId;
          const partnerId = isCreator
            ? serverSession.partnerId
            : serverSession.creatorId;
          const partnerName = isCreator
            ? serverSession.partnerName ?? 'Driver'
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
              locationService.startLocationTracking(
                sessionId,
                userId,
                channelRef.current
              );
              if (myDestinationRef.current && isCreator) {
                broadcastDestinationSet(
                  channelRef.current,
                  myDestinationRef.current,
                  userRef.current?.displayName || 'Driver',
                  userId
                );
              }
            }
          }
        } catch (err) {
          console.warn('[session-reconciliation] error:', err);
        }
      };

      // ── Sessions DB changes (partner joined / session ended / lifecycle updated) ──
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
            lease_expires_at?: string;
            max_expires_at?: string;
            scheduled_end_at?: string | null;
            checkin_id?: string;
            termination_reason?: string;
          };

          if (newRec.status === 'ended') {
            notify({
              id: `drive-ended-${Date.now()}`,
              type: 'session',
              priority: 'critical',
              title: 'Drive Ended',
              message: newRec.termination_reason === 'max_duration_reached'
                ? 'Maximum 24-hour drive limit reached.'
                : newRec.termination_reason === 'waiting_timeout'
                ? 'Session expired — 30 min waiting limit.'
                : 'Your partner ended the driving session.',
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

          if (newRec.lease_expires_at || newRec.scheduled_end_at) {
            dispatch({
              type: 'UPDATE_SESSION_LIFECYCLE',
              payload: {
                leaseExpiresAt: newRec.lease_expires_at,
                maxExpiresAt: newRec.max_expires_at,
                scheduledEndAt: newRec.scheduled_end_at,
                checkinId: newRec.checkin_id,
              },
            });
          }

          // Supabase may omit previous column values unless REPLICA IDENTITY FULL is enabled.
          // Deduplicate by the stable session/partner identity instead of inferring a join from payload.old.
          // Only notify the existing participant, never the partner who just joined, and only once
          // for an active session—even when heartbeats or reconnects repeat the row update.
          const joinedPartnerId = newRec.partner_id;
          if (newRec.status === 'active' && joinedPartnerId && joinedPartnerId !== userRef.current?.id) {
            const notificationKey = `${sessionId}:${joinedPartnerId}`;
            const seenPartnerJoins = partnerJoinNotificationKeysRef.current;

            if (!seenPartnerJoins.has(notificationKey)) {
              // Mark before awaiting so concurrent UPDATE callbacks cannot race into duplicate toasts.
              seenPartnerJoins.add(notificationKey);
              if (seenPartnerJoins.size > 100) {
                const recentKeys = Array.from(seenPartnerJoins);
                partnerJoinNotificationKeysRef.current = new Set(recentKeys.slice(-50));
              }

              await reconcileSession();
              if (channelRef.current !== channel) return;

              notify({
                id: `partner-joined-${notificationKey}`,
                type: 'session',
                priority: 'high',
                title: 'Partner Connected',
                message: 'Your partner joined your drive!',
                duration: 4000,
              });

              if (myDestinationRef.current && channelRef.current) {
                broadcastDestinationSet(
                  channelRef.current,
                  myDestinationRef.current,
                  userRef.current?.displayName || 'Driver',
                  userRef.current?.id || ''
                );
              }
            }
          }
        }
      );

      // ── Heartbeat and Lifecycle Monitor (every 45s) ───────────
      const heartbeatInterval = setInterval(async () => {
        if (channelRef.current !== channel) {
          clearInterval(heartbeatInterval);
          return;
        }
        try {
          const res = await authFetch(`/api/sessions/${sessionId}/heartbeat`, {
            method: 'POST',
          });
          if (!res.ok) {
            if (res.status === 404 || res.status === 410) {
              clearInterval(heartbeatInterval);
              dispatch({ type: 'CLEAR_SESSION' });
            }
            return;
          }
          const data = (await res.json()) as {
            status: string;
            terminationReason?: string;
            leaseExpiresAt?: string;
            maxExpiresAt?: string;
            scheduledEndAt?: string | null;
            checkinId?: string;
          };

          if (data.status === 'ended') {
            clearInterval(heartbeatInterval);
            notify({
              id: `session-ended-${Date.now()}`,
              type: 'session',
              priority: 'critical',
              title: 'Drive Ended',
              message: data.terminationReason === 'max_duration_reached'
                ? 'Maximum 24-hour drive limit reached.'
                : data.terminationReason === 'waiting_timeout'
                ? 'Session expired — 30 min waiting limit.'
                : 'Driving session ended.',
              duration: 5000,
            });
            locationService.stopLocationTracking();
            audioService.unloadAudio();
            if (channelRef.current) {
              supabase.removeChannel(channelRef.current);
              channelRef.current = null;
              setActiveChannel(null);
            }
            dispatch({ type: 'CLEAR_SESSION' });
            return;
          }

          if (data.leaseExpiresAt) {
            dispatch({
              type: 'UPDATE_SESSION_LIFECYCLE',
              payload: {
                leaseExpiresAt: data.leaseExpiresAt,
                maxExpiresAt: data.maxExpiresAt,
                scheduledEndAt: data.scheduledEndAt,
                checkinId: data.checkinId,
              },
            });
          }
        } catch {
          // Safe ignore transient heartbeat network error
        }
      }, 45000);

      // ── Realtime presence / connection monitoring ─────────────
      channel.subscribe((status) => {
        if (channelRef.current !== channel) {
          clearInterval(heartbeatInterval);
          return;
        }

        if (status === 'SUBSCRIBED') {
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
      setActiveChannel(channel);
      return channel;
    },
    [notify, openDestinationModal]
  );

  // ── Authoritative Sync Playback Tick (every 3s ONLY when local user is authority) ─
  useEffect(() => {
    if (
      !state.music.isPlaying ||
      !state.music.currentSong ||
      state.music.tickAuthorityUserId !== state.user?.id
    ) {
      return;
    }

    const timer = setInterval(async () => {
      const ch = channelRef.current;
      const song = musicRef.current.currentSong;
      const authorityId = musicRef.current.tickAuthorityUserId;
      const eventId = musicRef.current.activeEventId;
      if (!ch || !song || !eventId || authorityId !== userRef.current?.id) return;

      const positionMs = await audioService.getPosition();
      ch.send({
        type: 'broadcast',
        event: 'music_tick',
        payload: {
          songId: song.id,
          authorityUserId: authorityId,
          positionMs,
          eventId,
        },
      }).catch(() => {});
    }, 3000);

    return () => clearInterval(timer);
  }, [
    state.music.isPlaying,
    state.music.currentSong?.id,
    state.music.tickAuthorityUserId,
    state.user?.id,
  ]);

  // ── Cleanup Channel and Timers on Provider Unmount ────────────
  useEffect(() => {
    return () => {
      if (channelRef.current) {
        supabase.removeChannel(channelRef.current);
        channelRef.current = null;
      }
      if (scheduledStartTimerRef.current) {
        clearTimeout(scheduledStartTimerRef.current);
        scheduledStartTimerRef.current = null;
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
        <AppChannelContext.Provider value={activeChannel}>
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
  console.log('[destination_set] broadcasting to channel:', { destination, userName, userId });
  channel
    .send({
      type: 'broadcast',
      event: 'destination_set',
      payload: {
        eventId: `dest-set-${Date.now()}`,
        destination,
        userName,
        sourceUserId: userId,
        version: Date.now(),
      },
    })
    .then((res) => {
      console.log('[destination_set] broadcast sent result:', res);
    })
    .catch((err) => {
      console.error('[destination_set] broadcast sent error:', err);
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
  userId: string,
  eventId?: string
): void {
  const actualEventId = eventId || `music-inv-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  channel.send({
    type: 'broadcast',
    event: 'music_invite',
    payload: {
      eventId: actualEventId,
      songId: song.id,
      song,
      audioUrl: song.audioUrl,
      userName,
      sourceUserId: userId,
      positionMs,
    },
  });
}

export function broadcastSessionDecision(
  channel: RealtimeChannel,
  action: 'keep_6h' | 'end_1h' | 'end_2h' | 'end_now',
  leaseExpiresAt?: string,
  maxExpiresAt?: string,
  scheduledEndAt?: string | null,
  checkinId?: string,
  userName?: string
): void {
  channel.send({
    type: 'broadcast',
    event: 'session_decision',
    payload: {
      action,
      leaseExpiresAt,
      maxExpiresAt,
      scheduledEndAt,
      checkinId,
      userName,
    },
  }).catch(() => {});
}

export function broadcastMusicPause(
  channel: RealtimeChannel,
  positionMs: number,
  userName: string,
  songId: string,
  authorityUserId: string,
  requestingUserId: string,
  eventId?: string
): void {
  if (!songId || !requestingUserId) {
    console.warn('[broadcastMusicPause] Cannot broadcast pause without songId and requestingUserId');
    return;
  }
  channel.send({
    type: 'broadcast',
    event: 'music_pause',
    payload: {
      positionMs: Math.max(0, Math.round(positionMs)),
      userName,
      songId,
      authorityUserId: authorityUserId || requestingUserId,
      requestingUserId,
      eventId,
    },
  }).catch(() => {});
}

export function broadcastMusicResume(
  channel: RealtimeChannel,
  positionMs: number,
  userName: string,
  songId: string,
  authorityUserId: string,
  requestingUserId: string,
  eventId?: string
): void {
  if (!songId || !requestingUserId) {
    console.warn('[broadcastMusicResume] Cannot broadcast resume without songId and requestingUserId');
    return;
  }
  channel.send({
    type: 'broadcast',
    event: 'music_resume',
    payload: {
      positionMs: Math.max(0, Math.round(positionMs)),
      userName,
      songId,
      authorityUserId: authorityUserId || requestingUserId,
      requestingUserId,
      eventId,
    },
  }).catch(() => {});
}

export function broadcastMusicSeek(
  channel: RealtimeChannel,
  positionMs: number,
  songId: string,
  authorityUserId: string,
  requestingUserId: string,
  eventId?: string
): void {
  if (!songId || !requestingUserId || typeof positionMs !== 'number' || !isFinite(positionMs) || positionMs < 0) {
    console.warn('[broadcastMusicSeek] Cannot broadcast seek with invalid parameters');
    return;
  }
  channel.send({
    type: 'broadcast',
    event: 'music_seek',
    payload: {
      positionMs: Math.max(0, Math.round(positionMs)),
      songId,
      authorityUserId: authorityUserId || requestingUserId,
      requestingUserId,
      eventId,
    },
  }).catch(() => {});
}

export function broadcastMusicPlay(
  channel: RealtimeChannel,
  song: Song,
  positionMs: number,
  userName: string,
  userId?: string,
  eventId?: string
): void {
  const evId = eventId || `music-play-${Date.now()}`;
  broadcastMusicInvite(channel, song, positionMs, userName, userId || '', evId);
}

// ─── Custom Hooks ─────────────────────────────────────────────────────────────

export function useAppState(): AppState {
  return useContext(AppStateContext);
}

export function useAppDispatch(): React.Dispatch<AppAction> {
  return useContext(AppDispatchContext);
}

export function useChannel(): RealtimeChannel | null {
  return useContext(AppChannelContext);
}

export function useSetupChannel(): (
  sessionId: string,
  userId: string
) => RealtimeChannel | null {
  return useContext(SetupChannelContext);
}

export function useOpenDestinationModal(): () => void {
  return useContext(OpenDestinationModalContext);
}
