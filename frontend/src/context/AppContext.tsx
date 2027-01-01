import React, {
  createContext,
  useContext,
  useReducer,
  useRef,
  useCallback,
  useEffect,
  useLayoutEffect,
  useSyncExternalStore,
  ReactNode,
  useState,
} from 'react';
import { RealtimeChannel } from '@supabase/supabase-js';
import { AppState as RNAppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import {
  supabase,
  authFetch,
  mintIdentity,
  resolveIdentity,
} from '../services/supabaseClient';
import { startAuthBootstrap } from '../services/authBootstrap';
import {
  calculateProximity,
  ProximityResult,
} from '../utils/proximity';
import {
  createPositionSmoother,
  PositionSmoother,
} from '../utils/proximitySmoothing';
import * as locationService from '../services/locationService';
import * as audioService from '../services/audioPlayerService';
import { playVibeSound, categorizeVibe } from '../services/soundService';
import { useNotification } from './NotificationContext';
import { RouteOption } from '../services/routingService';
import { searchPlaces } from '../services/geocodingService';
import {
  getActiveSession,
  clearActiveSession,
  getPendingEnd,
  getPendingLeave,
  PersistedSessionContext,
} from '../services/sessionStorage';
import { sendSessionEnd } from '../services/sessionEnd';
import { maybeRequestBatteryExemption } from '../services/batteryExemption';
import {
  clearPartnerProGrant,
  getProEntitlement,
  identifyPurchasesUser,
  partnerProGrantHint,
  subscribeProChanges,
  verifyPartnerProGrant,
} from '../services/purchaseService';
import { createVibeThrottle } from '../utils/vibeThrottle';
import { sanitizePartnerSong, sanitizePartnerVibe } from '../services/music/validation';
import { ytPrepareBudgetMs } from '../services/music/youtubeTimeouts';
import { youtubeProvider } from '../services/music/YouTubeProvider';
import {
  startMarginMs,
  playbackPathKind,
  clockOffsetUsable,
  clockSampleFromExchange,
  clockSamplesNeeded,
  clockRefreshIntervalMs,
  ClockOffsetEstimator,
  driftCorrection,
  scheduledFireDelayMs,
  scheduledPlayPositionMs,
  seekLeadMs,
  alignToleranceMs,
  AuthorityStallGuard,
  startLeadMs,
  SETTLING_WINDOW_MS,
  PlaybackPathKind,
} from '../services/music/syncTiming';
import {
  backendCrossMatchSearchers,
} from '../services/music/crossMatch';
import { resolveReceiverTrack } from '../services/music/receiverTrack';
import {
  getEffectivePlaybackPath,
  resolveBackgroundSafeCandidates,
  SafeTrackCandidate,
} from '../services/music/backgroundSafeRouting';
import {
  ensureDriveNotificationSetup,
  registerDriveNotificationResponseListener,
  requestDriveNotificationPermission,
  showOrUpdateDriveNotification,
  dismissDriveNotification,
  lastDriveTransportActionAtMs,
} from '../services/driveNotificationService';
import {
  InterruptionNotificationPolicy,
  PARTNER_QUIET_MS,
  type InterruptionKind,
  type InterruptionNotice,
} from '../services/interruptionNotifications';
import {
  ensureInterruptionNotificationSetup,
  presentInterruptionNotice,
  dismissInterruptionIdentifier,
  dismissInterruptionNotices,
} from '../services/interruptionNotificationService';
import {
  TIMEOUT_BUDGETS_MS,
  heartbeatDelayMs,
  tickIntervalMs,
  handshakeWatchdogMs,
  positionUpdateIsNoop,
  locationUpdateIsNoop,
  membersNeedingStoredFix,
} from '../services/networkResilience';
import { createSelectorStore } from '../utils/selectorStore';
import { newEventId } from '../utils/eventId';
import {
  advanceDestinationVersion,
  isStaleDestinationVersion,
  nextMonotonicVersion,
} from '../utils/tapGuard';
import {
  foregroundResyncDecision,
  CHANNEL_PROBE_TIMEOUT_MS,
  CRITICAL_QUEUE_TTL_MS,
  CRITICAL_QUEUE_MAX,
  CRITICAL_SEND_TIMEOUT_MS,
  criticalQueueKey,
} from '../services/syncRecovery';
import { BroadcastOutbox } from '../services/broadcastOutbox';
import { createHeartbeatLoop } from '../services/heartbeatLoop';
import { retireStoredDrive } from '../services/storedDrive';
import {
  isProposalExpired,
  isProposalObsolete,
  proposalDeadline,
  PROPOSAL_WINDOW_MS,
  type RouteIdentity,
} from '../utils/routeProposalMatch';
import {
  admitDestinationChange,
  applyDestination,
  confirmDestination,
  parseDestination,
  rollbackDestination,
  sameDestination,
  serverRowIsNews,
  serverVersionOf,
  type DestinationSlice,
} from '../utils/destinationSync';
import {
  applyProposalVote,
  dequeueRouteProposal,
  enqueueRouteProposal,
  normalizeVibeTarget,
  vibeIsForMe,
  type DestinationLastChange,
  type RouteProposalVotes,
  type RouteVoteDecision,
} from '../utils/groupSemantics';
import {
  canStandInExtend,
  clockLabel,
  driveEndInfo,
  driveEndedByClockText,
} from '../utils/driveLease';
import {
  applyParticipantFix,
  clampMaxParticipants,
  isRosterSender,
  legacyRosterEntries,
  mergeRosterRecords,
  normalizeRosterEntries,
  nearestGapMeters,
  otherParticipants,
  rosterSenderSet,
  rosterSummary,
  type ParticipantRecord,
  type RosterEntry,
} from '../utils/participants';
import { admitFix, type FixGates } from '../utils/fixGate';
import { sendSessionLeave } from '../services/sessionGroup';
import {
  alwaysAllowForSender,
  clearOutgoingHandshake,
  electionClaimant,
  electionSilenceMs,
  HeldLease,
  shouldRepeatLeaseClaim,
  handoverSuccessor,
  presentReceiverIds,
  handshakeTimeoutDecision,
  leaseClaimAcceptable,
  markStarted,
  musicOrderSupersedes,
  outgoingHandshake,
  parseMutedSenders,
  readySetMarginInputs,
  recordDeclined,
  recordReady,
  registerOutgoingInvite,
  GROUP_START_TIMEOUT_MS,
  type MusicHandshake,
} from '../services/music/groupSync';
import {
  holdBackgroundTimers,
  needsBackgroundTimers,
  PAUSED_HOLD_MS,
} from '../services/backgroundTimers';
import {
  createMusicStateSaver,
  nextMusicSeq,
  readSavedMusic,
  type MusicSave,
} from '../services/music/musicOrder';

export type { ParticipantRecord, RosterEntry };

// ─── Types ────────────────────────────────────────────────────────────────────

export interface Song {
  id: string;
  title: string;
  artist: string;
  thumbnail: string;
  duration: number;
  audioUrl?: string;
  source?: 'audius' | 'spotify' | 'youtube';
  uri?: string;
  youtubeVideoId?: string;
  /** Who picked it. Set on this phone, never read from a payload. */
  addedByUserId?: string;
}

export interface RouteProposalItem {
  id: string;
  proposalId?: string;
  sessionId?: string;
  proposerId: string;
  proposerUserId?: string;
  proposerName: string;
  destinationVersion?: number;
  destinationName: string;
  routeId?: string;
  routeTitle?: string;
  alternativeRouteSummary?: string;
  /** Major road names of the proposed corridor (no coordinates).
   *  This — not the per-device rank title or origin fingerprint id —
   *  is what the recipient matches against their own alternatives. */
  corridorRoads?: string[];
  routeSummary?: {
    summary?: string;
    distanceMeters: number;
    durationSeconds: number;
    deltaDistanceMeters?: number;
    deltaDurationSeconds?: number;
  };
  deltaDistanceMeters?: number;
  deltaDurationSeconds?: number;
  expiresAt?: string;
  /** When this phone stops offering it (local clock). */
  expiresAtMs?: number;
  createdAt?: number;
  status?: 'pending' | 'accepted' | 'rejected' | 'expired';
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
  /** Roster-bound sender id; name/colour derive from the roster,
   *  never from the payload's self-asserted name. */
  fromUserId?: string | null;
  fromColorIndex?: number | null;
  /** True when sent to me specifically (not Everyone). */
  targetedAtMe?: boolean;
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
  sessionRecoveryReady: boolean;
  // True once session recovery has confirmed a stored session belongs
  // to the signed-in user and a backend restore is under way. The
  // navigator holds its first paint on a "Reconnecting…" screen while
  // this is true and recovery hasn't settled, instead of mounting at
  // Home and visibly jumping into the drive seconds later (the resume
  // flash). Users with no stored session never set it, so their first
  // paint is exactly as fast as before.
  recoveryTargetLive: boolean;
  recoveryError: string | null;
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
    // Group drives (Phase 2): capacity chosen at create (2 = the
    // classic pair) and whether the host has locked further joins.
    maxParticipants?: number;
    codeLocked?: boolean;
    hostId?: string;
  } | null;
  partner: {
    id: string;
    displayName: string;
    isConnected: boolean;
    proximity: ProximityData | null;
    lastSeen: number | null;
    location?: { latitude: number; longitude: number } | null;
    // True when the partner's latest fix was flagged by their OS as a
    // mock/test location. Surfaced as a neutral "Test location" chip —
    // flagged, never blocked (emulators and test devices report this
    // legitimately).
    locationMocked?: boolean;
  } | null;
  // The partner's latest position, held independently of the partner
  // record itself. Broadcasts can arrive before PARTNER_CONNECTED has
  // landed (join converges via heartbeat, up to 20s later); keying the
  // position off the partner record silently discarded those early
  // fixes and the partner stayed invisible for that whole window.
  // PARTNER_CONNECTED adopts this buffered value when it lands.
  partnerLocation: {
    latitude: number;
    longitude: number;
    proximity: ProximityData | null;
    mocked: boolean;
    updatedAt: number;
    // PR #42: sender speed/heading for receiver dead reckoning
    // (display only). Null from old builds / persisted-row catch-up.
    speedMps: number | null;
    headingDeg: number | null;
  } | null;
  // Epoch ms of the newest partner fix, mirroring lastPartnerFixAtRef
  // into state so the drive screen can render staleness honestly:
  // past ~15s without a fix the partner card shows "Last seen …" and
  // the map puck dims, instead of the partner looking perfectly live
  // until the 2-minute marker hide removes them without a word.
  partnerLastFixAt: number | null;
  // Group roster (Phase 2): every member in join order, including
  // me, each with their own live fix/freshness. The legacy partner
  // fields above remain the first other member, so 2-device UI is
  // untouched; group UI reads this. Records are identity-stable:
  // an unchanged member keeps their object across merges/fixes.
  participants: ParticipantRecord[];
  // Member the UI is focused on (meet/theirs target, partner card).
  // Null = legacy partner. A selection that leaves falls back.
  selectedParticipantId: string | null;
  // Connection quality derived from the realtime channel status and
  // the heartbeat's failure streak (see deriveConnectionQuality).
  // Drives the drive screen's status pill; 'live' renders nothing.
  connectionQuality: 'live' | 'weak' | 'offline';
  // True while my own fixes stay coarse (>50m for ~15s): weak
  // satellite geometry — cloud cover, urban canyon, indoors. An
  // honesty flag for the UI, never a blocker.
  gpsWeak: boolean;
  myLocation: {
    latitude: number;
    longitude: number;
    heading?: number | null;
    speed?: number | null;
    accuracy?: number | null;
    updatedAtMs?: number;
  } | null;
  myDestination: DestinationData | null;
  destinationVersion: number;
  /** Server version of the shown destination (destinationSync.ts). */
  destinationServerVersion: number | null;
  /** My change awaiting the server. */
  pendingDestination: DestinationSlice['pendingDestination'];
  /** Who last set/cleared the shared destination (attribution +
   *  other-person cooldown). Anyone may change it. */
  destinationLastChange: DestinationLastChange | null;
  alwaysAllowMusic: boolean;
  /** Members whose picks prompt instead of auto-accepting (local only). */
  mutedMusicSenderIds: string[];
  music: {
    currentSong: Song | null;
    isPlaying: boolean;
    positionMs: number;
    durationMs: number;
    syncStatus: 'idle' | 'syncing' | 'synced' | 'error';
    playbackState: 'idle' | 'loading' | 'ready' | 'playing' | 'paused' | 'error';
    tickAuthorityUserId: string | null;
    activeEventId: string | null;
    revision: number;
    eventSeq: number;
    partnerSyncRequest: { song: Song; fromName: string; positionMs: number } | null;
    // A music invite the partner sent that is still acceptable. The
    // actionable notification lives only 9s, but the invite itself
    // stays joinable until it is accepted, dismissed, or superseded —
    // this is what the Music tab's join card renders, so a receiver
    // who missed the notification is never locked out of the song.
    pendingInvite: {
      eventId: string;
      songTitle: string;
      songArtist?: string;
      partnerName: string;
    } | null;
    // The background-safe copy currently standing in for the user's
    // pick (PR #23): after a backgrounding migration, the PLAYING
    // instance of currentSong lives on Spotify Connect or native
    // Audius while currentSong itself stays the user's pick. Keyed
    // by song id — the reducer drops it the moment a different song
    // becomes current, and the track-end handlers clear it
    // explicitly. The player renders one subtle line from this.
    pathOverride: {
      songId: string;
      path: 'spotify-connect' | 'audius-native';
      label: string;
    } | null;
  };
  lastVibe: VibeItem | null;
  /** Head of routeProposalQueue — the one incoming suggestion
   *  banner on screen. Kept in sync by the reducer. */
  routeProposal: RouteProposalItem | null;
  /** Incoming suggestions, one banner at a time (max 3 queued,
   *  never stacked modals while driving). */
  routeProposalQueue: RouteProposalItem[];
  /** Proposal THIS device made. Local-decide + tally (Phase 3B):
   *  I already switched my own route; each other driver decides
   *  for their own car only and their vote lands here. No vote —
   *  majority or otherwise — ever reroutes or reverts anyone. */
  outgoingRouteProposal: {
    proposalId: string;
    identity: RouteIdentity;
    previousIdentity: RouteIdentity | null;
    /** Roster snapshot at proposal time, proposer excluded. */
    eligibleVoterIds: string[];
    votes: RouteProposalVotes;
    summary?: string;
    expiresAtMs: number;
  } | null;
  acceptedAlternativeRoute: RouteOption | { proposalId: string; summary: string } | null;
  navInvite: { fromName: string; fromUserId: string; at: number } | null;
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
  | {
      type: 'SET_PARTNER_LOCATION';
      payload: {
        latitude: number;
        longitude: number;
        proximity?: ProximityData;
        mocked?: boolean;
        // When the fix was TAKEN (row timestamp for catch-up/poll,
        // broadcast timestamp live). Freshness derives from this —
        // never from receipt time (PR #33, audit D3: an hours-old
        // catch-up row used to stamp lastSeen=now and present live).
        fixAt?: number;
        // PR #42: sender motion for dead reckoning (display only).
        speedMps?: number | null;
        headingDeg?: number | null;
        accuracyM?: number | null;
      };
    }
  | { type: 'SET_PARTNER_LAST_FIX_AT'; payload: number | null }
  | {
      type: 'SET_PARTICIPANTS';
      payload: { entries: RosterEntry[]; maxParticipants?: number };
    }
  | {
      type: 'SET_PARTICIPANT_LOCATION';
      payload: {
        userId: string;
        latitude: number;
        longitude: number;
        fixAt: number;
        proximity?: ProximityData | null;
        mocked?: boolean;
        speedMps?: number | null;
        headingDeg?: number | null;
        accuracyM?: number | null;
      };
    }
  | { type: 'SELECT_PARTICIPANT'; payload: string | null }
  // Proximity recomputed from MY movement against the partner's
  // last known point. Freshness fields are deliberately untouched:
  // my moving must never make a quiet partner look live.
  | { type: 'SET_PARTNER_PROXIMITY'; payload: ProximityData }
  | { type: 'SET_CONNECTION_QUALITY'; payload: AppState['connectionQuality'] }
  | { type: 'SET_GPS_WEAK'; payload: boolean }
  | {
      type: 'SET_MY_LOCATION';
      payload: {
        latitude: number;
        longitude: number;
        heading?: number | null;
        speed?: number | null;
        accuracy?: number | null;
      };
    }
  | {
      type: 'SET_MY_DESTINATION';
      payload:
        | DestinationData
        | null
        | {
            destination: DestinationData | null;
            version?: number;
            serverVersion?: number | null;
            lastChange?: DestinationLastChange | null;
            /** My own change: undone unless confirmed. */
            changeId?: string;
          };
    }
  | {
      type: 'CONFIRM_DESTINATION';
      payload: {
        changeId: string;
        destination: DestinationData | null;
        serverVersion: number | null;
        lastChange?: DestinationLastChange | null;
      };
    }
  | { type: 'ROLLBACK_DESTINATION'; payload: { changeId: string } }
  | { type: 'SET_DESTINATION_SERVER_VERSION'; payload: number | null }
  | { type: 'EXPIRE_ROUTE_PROPOSALS'; payload: { nowMs: number } }
  | { type: 'SET_ALWAYS_ALLOW_MUSIC'; payload: boolean }
  | { type: 'SET_MUTED_MUSIC_SENDERS'; payload: string[] }
  | { type: 'SET_CURRENT_SONG'; payload: Song | null }
  | { type: 'SET_PLAYBACK_STATE'; payload: AppState['music']['playbackState'] }
  | { type: 'SET_TICK_AUTHORITY'; payload: string | null }
  | { type: 'SET_ACTIVE_EVENT_ID'; payload: string | null }
  | { type: 'SET_MUSIC_REVISION'; payload: number }
  | { type: 'SET_MUSIC_EVENT_SEQ'; payload: number }
  | { type: 'SET_AUDIO_URL'; payload: { songId: string; audioUrl: string } }
  | { type: 'SET_PLAYING'; payload: boolean }
  | { type: 'UPDATE_POSITION'; payload: { positionMs: number; durationMs?: number } }
  | { type: 'SET_SYNC_STATUS'; payload: 'idle' | 'syncing' | 'synced' | 'error' }
  | { type: 'SET_PARTNER_SYNC_REQUEST'; payload: AppState['music']['partnerSyncRequest'] }
  | { type: 'SET_PENDING_INVITE'; payload: AppState['music']['pendingInvite'] }
  | { type: 'SET_PATH_OVERRIDE'; payload: AppState['music']['pathOverride'] }
  | { type: 'SET_LAST_VIBE'; payload: VibeItem | null }
  | { type: 'SET_ROUTE_PROPOSAL'; payload: RouteProposalItem | null }
  | { type: 'SET_OUTGOING_ROUTE_PROPOSAL'; payload: AppState['outgoingRouteProposal'] }
  | {
      type: 'APPLY_ROUTE_PROPOSAL_VOTE';
      payload: {
        proposalId: string;
        voterId: string;
        decision: RouteVoteDecision;
      };
    }
  | {
      type: 'SET_NAV_INVITE';
      payload: { fromName: string; fromUserId: string; at: number } | null;
    }
  | { type: 'WITHDRAW_NAV_INVITE'; payload: string }
  | { type: 'SET_ACCEPTED_ALTERNATIVE_ROUTE'; payload: RouteOption | { proposalId: string; summary: string } | null }
  | { type: 'SESSION_RECOVERY_TARGET_LIVE' }
  | { type: 'SESSION_RECOVERY_COMPLETE'; payload: { recovered: boolean } }
  | { type: 'SESSION_RECOVERY_ERROR'; payload: string }
  | { type: 'CLEAR_RECOVERY_ERROR' };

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
  revision: 1,
  eventSeq: 1,
  partnerSyncRequest: null,
  pendingInvite: null,
  pathOverride: null,
};

const initialState: AppState = {
  user: null,
  authReady: false,
  sessionRecoveryReady: false,
  recoveryTargetLive: false,
  recoveryError: null,
  session: null,
  partner: null,
  partnerLocation: null,
  partnerLastFixAt: null,
  participants: [],
  selectedParticipantId: null,
  connectionQuality: 'live',
  gpsWeak: false,
  myLocation: null,
  myDestination: null,
  destinationVersion: 0,
  destinationServerVersion: null,
  pendingDestination: null,
  destinationLastChange: null,
  alwaysAllowMusic: true,
  mutedMusicSenderIds: [],
  music: initialMusic,
  lastVibe: null,
  routeProposal: null,
  routeProposalQueue: [],
  outgoingRouteProposal: null,
  acceptedAlternativeRoute: null,
  navInvite: null,
};

// ─── Storage Keys ─────────────────────────────────────────────────────────────

export const ALWAYS_ALLOW_MUSIC_KEY = '@parallel_drive_always_allow_music';
export const MUTED_MUSIC_SENDERS_KEY = '@parallel_drive_muted_music_senders';

// GPS-weak detection (PR #22): my own fix accuracy staying above
// 50m continuously for ~15s means weak satellite geometry. The
// watcher already requests the best profile it can — this only
// labels the result honestly for the UI.
const GPS_WEAK_ACCURACY_METERS = 50;
const GPS_WEAK_SUSTAIN_MS = 15_000;

// ─── Reducer ──────────────────────────────────────────────────────────────────

function reducer(state: AppState, action: AppAction): AppState {
  switch (action.type) {
    case 'AUTH_READY':
      return { ...state, authReady: true, user: action.payload };

    case 'SESSION_RECOVERY_TARGET_LIVE':
      return { ...state, recoveryTargetLive: true };

    case 'SESSION_RECOVERY_COMPLETE':
      return {
        ...state,
        sessionRecoveryReady: true,
        recoveryError: null,
        // Recovery has settled either way; the restore gate (if it
        // engaged) releases on sessionRecoveryReady regardless, and
        // the flag must not leak into a later cold start's logic.
        recoveryTargetLive: false,
      };

    case 'SESSION_RECOVERY_ERROR':
      return {
        ...state,
        sessionRecoveryReady: true,
        recoveryError: action.payload,
      };

    case 'CLEAR_RECOVERY_ERROR':
      return {
        ...state,
        recoveryError: null,
      };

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
        recoveryTargetLive: false,
        session: null,
        partner: null,
        partnerLocation: null,
        partnerLastFixAt: null,
        participants: [],
        selectedParticipantId: null,
        connectionQuality: 'live',
        gpsWeak: false,
        myLocation: null,
        myDestination: null,
        destinationVersion: 0,
        destinationServerVersion: null,
        pendingDestination: null,
        destinationLastChange: null,
        music: initialMusic,
        lastVibe: null,
        routeProposal: null,
        routeProposalQueue: [],
        outgoingRouteProposal: null,
        acceptedAlternativeRoute: null,
        navInvite: null,
      };

    case 'SET_PARTNER':
      return { ...state, partner: action.payload };

    case 'PARTNER_CONNECTED': {
      const known = state.participants.some(
        (r) => r.userId === action.payload.id
      );
      const participants = known
        ? state.participants
        : mergeRosterRecords(state.participants, [
            ...state.participants,
            {
              userId: action.payload.id,
              displayName: action.payload.displayName,
              role: 'member' as const,
              colorIndex: 1,
              joinedAt: null,
              lastSeenAt: null,
            },
          ]);
      // Same partner reconnecting: adopt the buffered standalone
      // fix (received before the partner record existed) so the
      // marker and distance are already correct the moment they
      // "connect". A DIFFERENT partner (group: first joiner left,
      // next member becomes legacy partner) must never inherit the
      // previous person's position — adopt their roster record's
      // fix instead, or nothing until their next broadcast.
      const samePartner =
        !state.partner || state.partner.id === action.payload.id;
      const rosterRecord = participants.find(
        (r) => r.userId === action.payload.id
      );
      return {
        ...state,
        participants,
        partner: {
          id: action.payload.id,
          displayName: action.payload.displayName,
          isConnected: true,
          proximity: samePartner
            ? state.partner?.proximity ??
              state.partnerLocation?.proximity ??
              rosterRecord?.proximity ??
              null
            : rosterRecord?.proximity ?? null,
          lastSeen: samePartner
            ? state.partnerLocation?.updatedAt ??
              rosterRecord?.lastFixAt ??
              null
            : rosterRecord?.lastFixAt ?? null,
          location: samePartner
            ? state.partner?.location ??
              (state.partnerLocation
                ? {
                    latitude: state.partnerLocation.latitude,
                    longitude: state.partnerLocation.longitude,
                  }
                : rosterRecord?.location ?? null)
            : rosterRecord?.location ?? null,
          locationMocked: samePartner
            ? state.partnerLocation?.mocked ??
              state.partner?.locationMocked ??
              rosterRecord?.locationMocked
            : rosterRecord?.locationMocked,
        },
        session: state.session ? { ...state.session, status: 'active' } : null,
      };
    }

    case 'PARTNER_DISCONNECTED':
      return {
        ...state,
        partner: state.partner ? { ...state.partner, isConnected: false } : null,
      };

    case 'SET_PARTNER_LOCATION': {
      // The standalone buffer is written UNCONDITIONALLY: fixes that
      // arrive while the partner record is still null (join not yet
      // converged) used to be discarded by the `state.partner ? … :
      // null` shape below, and the partner stayed invisible until the
      // next broadcast happened to land after PARTNER_CONNECTED.
      const fixAt =
        typeof action.payload.fixAt === 'number' && isFinite(action.payload.fixAt)
          ? action.payload.fixAt
          : Date.now();
      const buffered = {
        latitude: action.payload.latitude,
        longitude: action.payload.longitude,
        proximity: action.payload.proximity ?? state.partnerLocation?.proximity ?? null,
        mocked:
          typeof action.payload.mocked === 'boolean'
            ? action.payload.mocked
            : state.partnerLocation?.mocked ?? false,
        updatedAt: fixAt,
        speedMps:
          typeof action.payload.speedMps === 'number'
            ? action.payload.speedMps
            : null,
        headingDeg:
          typeof action.payload.headingDeg === 'number'
            ? action.payload.headingDeg
            : null,
      };
      return {
        ...state,
        participants: state.partner
          ? applyParticipantFix(state.participants, state.partner.id, {
              latitude: action.payload.latitude,
              longitude: action.payload.longitude,
              fixAt,
              proximity: action.payload.proximity ?? null,
              ...(typeof action.payload.mocked === 'boolean'
                ? { mocked: action.payload.mocked }
                : null),
              speedMps: action.payload.speedMps ?? null,
              headingDeg: action.payload.headingDeg ?? null,
              accuracyM: action.payload.accuracyM ?? null,
            })
          : state.participants,
        partnerLocation: buffered,
        partner: state.partner
          ? {
              ...state.partner,
              location: { latitude: action.payload.latitude, longitude: action.payload.longitude },
              // Proximity rides along when the sender handler computed
              // it — one dispatch per partner tick instead of two (each
              // dispatch re-renders every global-state consumer).
              ...(action.payload.proximity
                ? { proximity: action.payload.proximity }
                : null),
              // Mock flag rides along only when the sender reported
              // one, so a source that never sends it (the persisted-row
              // catch-up) doesn't clear a known flag.
              ...(typeof action.payload.mocked === 'boolean'
                ? { locationMocked: action.payload.mocked }
                : null),
              // Single freshness truth: lastSeen IS the fix time,
              // and a stale catch-up row does not resurrect
              // isConnected (PR #33, audit D3).
              lastSeen: fixAt,
              isConnected: Date.now() - fixAt < 120_000,
            }
          : null,
      };
    }

    case 'SET_PARTNER_LAST_FIX_AT':
      return { ...state, partnerLastFixAt: action.payload };

    case 'SET_PARTICIPANTS': {
      const participants = mergeRosterRecords(
        state.participants,
        action.payload.entries
      );
      // Selection falls back to the legacy partner when the
      // selected member leaves (or turns out to be me).
      const selectedParticipantId =
        state.selectedParticipantId &&
        state.selectedParticipantId !== state.user?.id &&
        participants.some((r) => r.userId === state.selectedParticipantId)
          ? state.selectedParticipantId
          : null;
      const maxParticipants =
        action.payload.maxParticipants != null
          ? clampMaxParticipants(action.payload.maxParticipants)
          : state.session?.maxParticipants;
      if (
        participants === state.participants &&
        selectedParticipantId === state.selectedParticipantId &&
        maxParticipants === state.session?.maxParticipants
      ) {
        return state;
      }
      return {
        ...state,
        participants,
        selectedParticipantId,
        session:
          state.session && maxParticipants != null
            ? { ...state.session, maxParticipants }
            : state.session,
      };
    }

    case 'SET_PARTICIPANT_LOCATION': {
      const participants = applyParticipantFix(
        state.participants,
        action.payload.userId,
        action.payload
      );
      return participants === state.participants
        ? state
        : { ...state, participants };
    }

    case 'SELECT_PARTICIPANT':
      if (action.payload === state.selectedParticipantId) return state;
      return { ...state, selectedParticipantId: action.payload };

    case 'SET_PARTNER_PROXIMITY': {
      if (!state.partner && !state.partnerLocation) return state;
      return {
        ...state,
        partner: state.partner
          ? { ...state.partner, proximity: action.payload }
          : null,
        partnerLocation: state.partnerLocation
          ? { ...state.partnerLocation, proximity: action.payload }
          : null,
      };
    }

    case 'SET_CONNECTION_QUALITY':
      return { ...state, connectionQuality: action.payload };

    case 'SET_GPS_WEAK':
      return { ...state, gpsWeak: action.payload };

    case 'SET_MY_LOCATION': {
      // PR #40 dispatch coalescing: GPS jitter (<3m within 2s, no
      // heading swing) changes nothing visible, but every dispatch
      // re-renders all context consumers (drive screen + kept-alive
      // Music tab). On a weak link that storm is what made the
      // Music tab unscrollable. Freshness still advances: any fix
      // ≥2s after the stored one always lands.
      if (locationUpdateIsNoop(state.myLocation, action.payload, Date.now())) {
        return state;
      }
      return {
        ...state,
        myLocation: { ...action.payload, updatedAtMs: Date.now() },
      };
    }

    case 'SET_MY_DESTINATION': {
      // A destination change invalidates every live route
      // proposal (they were calculated against the old one).
      const change =
        action.payload &&
        typeof action.payload === 'object' &&
        'destination' in action.payload
          ? action.payload
          : { destination: action.payload as DestinationData | null };
      return applyDestination(state, change, Date.now());
    }

    case 'CONFIRM_DESTINATION':
      return confirmDestination(state, action.payload, Date.now());

    case 'ROLLBACK_DESTINATION':
      return rollbackDestination(state, action.payload.changeId);

    case 'SET_DESTINATION_SERVER_VERSION':
      return state.destinationServerVersion === action.payload
        ? state
        : { ...state, destinationServerVersion: action.payload };

    case 'SET_ALWAYS_ALLOW_MUSIC':
      return { ...state, alwaysAllowMusic: action.payload };

    case 'SET_MUTED_MUSIC_SENDERS':
      return { ...state, mutedMusicSenderIds: action.payload };

    case 'SET_CURRENT_SONG':
      return {
        ...state,
        music: {
          ...state.music,
          currentSong: action.payload,
          // DO NOT auto-set isPlaying to true here!
          isPlaying: false,
          positionMs: 0,
          durationMs: action.payload?.duration ? action.payload.duration * 1000 : 0,
          partnerSyncRequest: null,
          playbackState: action.payload ? 'loading' : 'idle',
          // A background-safe override belongs to ONE song: it
          // survives the same-song re-dispatches the migration
          // handshake itself performs, and dies the moment a
          // different song becomes current (next selection, skip,
          // auto-advance, a partner's fresh pick).
          pathOverride:
            state.music.pathOverride &&
            action.payload &&
            state.music.pathOverride.songId === action.payload.id
              ? state.music.pathOverride
              : null,
        },
      };

    case 'SET_PATH_OVERRIDE':
      return {
        ...state,
        music: { ...state.music, pathOverride: action.payload },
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

    case 'SET_MUSIC_REVISION':
    case 'SET_MUSIC_EVENT_SEQ':
      return {
        ...state,
        music: { ...state.music, revision: action.payload, eventSeq: action.payload },
      };

    case 'SET_ROUTE_PROPOSAL': {
      // Item = enqueue behind the one visible banner (dedupe +
      // cap inside); null = pop the head (decided/dismissed) and
      // show the next queued suggestion, if any.
      const nowMs = Date.now();
      const live = state.routeProposalQueue.some((p) => isProposalExpired(p, nowMs))
        ? state.routeProposalQueue.filter((p) => !isProposalExpired(p, nowMs))
        : state.routeProposalQueue;
      const queue = action.payload
        ? enqueueRouteProposal(live, action.payload)
        : dequeueRouteProposal(state.routeProposalQueue);
      if (queue === state.routeProposalQueue) return state;
      return {
        ...state,
        routeProposalQueue: queue as RouteProposalItem[],
        routeProposal: queue[0] ?? null,
      };
    }

    case 'EXPIRE_ROUTE_PROPOSALS': {
      const queue = state.routeProposalQueue.filter(
        (p) => !isProposalExpired(p, action.payload.nowMs)
      );
      if (queue.length === state.routeProposalQueue.length) return state;
      return { ...state, routeProposalQueue: queue, routeProposal: queue[0] ?? null };
    }

    case 'SET_OUTGOING_ROUTE_PROPOSAL':
      return { ...state, outgoingRouteProposal: action.payload };

    case 'APPLY_ROUTE_PROPOSAL_VOTE': {
      const outgoing = state.outgoingRouteProposal;
      if (!outgoing || outgoing.proposalId !== action.payload.proposalId) {
        return state;
      }
      const votes = applyProposalVote(
        outgoing.votes,
        outgoing.eligibleVoterIds,
        action.payload.voterId,
        action.payload.decision
      );
      if (votes === outgoing.votes) return state;
      return {
        ...state,
        outgoingRouteProposal: { ...outgoing, votes },
      };
    }

    case 'SET_NAV_INVITE':
      return { ...state, navInvite: action.payload };
    case 'WITHDRAW_NAV_INVITE':
      return state.navInvite?.fromUserId === action.payload
        ? { ...state, navInvite: null }
        : state;

    case 'SET_ACCEPTED_ALTERNATIVE_ROUTE':
      return { ...state, acceptedAlternativeRoute: action.payload };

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

    case 'UPDATE_POSITION': {
      // PR #40: position poll (1s) + authority tick (1s) both land
      // here; sub-500ms changes are invisible on a whole-second
      // scrubber and must not re-render the app.
      if (
        positionUpdateIsNoop(
          state.music.positionMs,
          state.music.durationMs,
          action.payload.positionMs,
          action.payload.durationMs
        )
      ) {
        return state;
      }
      return {
        ...state,
        music: {
          ...state.music,
          positionMs: action.payload.positionMs,
          durationMs: action.payload.durationMs ?? state.music.durationMs,
        },
      };
    }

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

    case 'SET_PENDING_INVITE':
      return {
        ...state,
        music: { ...state.music, pendingInvite: action.payload },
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
const RetryRecoveryContext = createContext<() => Promise<void>>(async () => {});

// ─── Provider Component ───────────────────────────────────────────────────────

// PR #41 selector store: mirrors reducer state so components can
// subscribe to a narrow slice (useAppSelector) instead of the whole
// AppState object. Module singleton — there is exactly one provider.
const appSelectorStore = createSelectorStore<AppState>(initialState);

export function AppProvider({ children }: { children: ReactNode }): React.ReactElement {
  const [state, dispatch] = useReducer(reducer, initialState);
  // Publish to selector subscribers before paint so a slice change
  // and the context render land in the same frame.
  useLayoutEffect(() => {
    appSelectorStore.setState(state);
  }, [state]);
  const [activeChannel, setActiveChannel] = useState<RealtimeChannel | null>(null);
  const channelRef = useRef<RealtimeChannel | null>(null);
  const lastProAnnounceRef = useRef(0);
  const { notify } = useNotification();

  // Handshake and playback refs
  const pendingInviteRef = useRef<string | null>(null);
  // PR #40 receiver handshake watchdog timers (see armReceiverWatchdog
  // in setupChannel): a prepared receiver must never wait forever
  // for a music_start_at that a weak link may have eaten.
  const receiverWatchdogRef = useRef<{
    eventId: string;
    timers: ReturnType<typeof setTimeout>[];
  } | null>(null);
  const clearReceiverWatchdog = useCallback((eventId?: string) => {
    const wd = receiverWatchdogRef.current;
    if (!wd) return;
    if (eventId && wd.eventId !== eventId) return;
    wd.timers.forEach((t) => clearTimeout(t));
    receiverWatchdogRef.current = null;
  }, []);
  // The live executeAccept closure for the currently pending invite, so
  // the Music tab's join card can accept long after the 9s notification
  // has expired (see registerPendingInviteHandlers below).
  const pendingAcceptRef = useRef<(() => void) | null>(null);

  // ── Background-safe migration refs (PR #23) ──────────────────────
  // The debounce between AppState 'background' and the migration
  // attempt (transient backgroundings must not churn the player).
  const migrationDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // "Once per track per backgrounding": the last attempted
  // (songId, backgrounding instant) pair. A new backgrounding — or a
  // new track — earns a fresh attempt; the same one never retries.
  const migrationAttemptRef = useRef<{ songId: string; backgroundedAt: number } | null>(null);
  // A paired migration in flight: the position captured from the
  // fragile player BEFORE the safe copy replaced it. The music_ready
  // handler reads the target position from here — its own
  // getPosition() would read the freshly prepared safe player,
  // still sitting at 0.
  const migrationStartRef = useRef<{ eventId: string; positionMs: number } | null>(null);
  // Solo-start fallback for a paired migration whose partner never
  // readies (old build, dismissed prompt): mirrors the invite
  // timeout in MusicTab's selection flow.
  const migrationFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Song id with no safe path, owed a notice when the user next
  // returns to the foreground (notifying into the background would
  // be invisible anyway).
  const pendingSafePathNoticeRef = useRef<string | null>(null);
  const scheduledStartTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduledResumeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Watermark of the newest transport event (pause/resume/start) applied
  // on this device. Pause and resume broadcasts used to be ordered by
  // arrival alone, and pending resume/start timers were never cancelled
  // by a pause — the cross-device "pause war". Handlers now compare
  // against this watermark (pause wins ties) and a pause cancels both
  // scheduled timers.
  const lastTransportRef = useRef<{ seq: number; serverTs: number; kind: 'pause' | 'resume' | 'start' }>({
    seq: 0,
    serverTs: 0,
    kind: 'pause',
  });

  // AppState mirror refs for stale-free asynchronous event handlers
  const userRef = useRef(state.user);
  userRef.current = state.user;
  const partnerRef = useRef(state.partner);
  partnerRef.current = state.partner;
  // Group roster mirror + sender-binding set. The set rebuilds only
  // when the roster array identity changes (merge/fix), and fix
  // dispatches keep membership identical, so handlers always read
  // current membership without subscribing to state.
  const sessionRef = useRef(state.session);
  sessionRef.current = state.session;
  const participantsRef = useRef(state.participants);
  participantsRef.current = state.participants;
  const rosterSenderSetRef = useRef<Set<string>>(new Set());
  const rosterSenderSetSourceRef = useRef<ParticipantRecord[] | null>(null);
  if (rosterSenderSetSourceRef.current !== state.participants) {
    rosterSenderSetSourceRef.current = state.participants;
    rosterSenderSetRef.current = rosterSenderSet(
      state.participants,
      state.user?.id
    );
  }
  const musicRef = useRef(state.music);
  musicRef.current = state.music;
  const myLocationRef = useRef(state.myLocation);
  myLocationRef.current = state.myLocation;
  const myDestinationRef = useRef(state.myDestination);
  myDestinationRef.current = state.myDestination;
  // ── Interruption notifications (background-hours) ─────────────
  // Pure policy decides, platform service presents. Foreground =
  // not backgrounded: in-app toasts/state own the foreground, so
  // notices only ever fire while minimised/screen-off. Local only,
  // zero network. Reset per drive in the drive-surface effect.
  const interruptionPolicyRef = useRef(new InterruptionNotificationPolicy());
  // Group summary body for notices in a >2 drive ("4 drivers ·
  // nearest Ana 1.2 km · 2 live · 1 stale"); undefined for the
  // classic pair so 2-driver copy stays byte-identical. Computed
  // from refs at notice time only — never on a render path.
  const groupSummaryForNotice = useCallback((): string | null => {
    const participants = participantsRef.current;
    if (participants.length <= 2) return null;
    return rosterSummary(
      participants,
      userRef.current?.id,
      Date.now(),
      myLocationRef.current
    );
  }, []);
  const presentInterruption = useCallback((notice: InterruptionNotice | null) => {
    if (!notice) return;
    // A notice supersedes what it collapses/replaces in the shade
    // (recovery over its quiet alert, quiet aggregate over the
    // individual alerts, sync recovery over sync-lost).
    for (const identifier of notice.dismissIdentifiers ?? []) {
      dismissInterruptionIdentifier(identifier);
    }
    void presentInterruptionNotice(notice);
  }, []);
  const presentInterruptions = useCallback(
    (notices: InterruptionNotice[]) => {
      for (const notice of notices) presentInterruption(notice);
    },
    [presentInterruption]
  );
  const interruptionEvent = useCallback(
    (
      kind: Exclude<
        InterruptionKind,
        'partner_quiet' | 'partner_recovered' | 'sync_lost' | 'sync_recovered'
      >,
      detail?: string | null,
      dedupeKey?: string | null,
      opts?: {
        /** Who actually did it — attribution, per-participant
         *  identifier and cooldown. Defaults to the legacy partner
         *  (2-driver callers that cannot name an actor). */
        actorId?: string | null;
        actorName?: string | null;
        audience?: 'targeted' | 'everyone';
      }
    ) => {
      presentInterruption(
        interruptionPolicyRef.current.event({
          kind,
          foreground: RNAppState.currentState !== 'background',
          nowMs: Date.now(),
          actorId: opts?.actorId ?? partnerRef.current?.id,
          actorName:
            opts?.actorName ??
            (opts?.actorId
              ? participantsRef.current.find((r) => r.userId === opts.actorId)
                  ?.displayName
              : partnerRef.current?.displayName),
          detail,
          dedupeKey,
          groupSummary: groupSummaryForNotice,
          audience: opts?.audience,
        })
      );
    },
    [presentInterruption, groupSummaryForNotice]
  );
  // Attribution for catch-up paths where the actor is not in the
  // payload: a destination changed while we were offline has no
  // persisted author, so in a group it is honestly "A driver" —
  // never the legacy partner's name pinned on someone else's
  // change. In a pair the actor can only be the partner.
  const unknownActorOpts = useCallback((): {
    actorId: string | null;
    actorName: string | null;
  } => {
    if (participantsRef.current.length > 2) {
      return { actorId: '', actorName: 'A driver' };
    }
    return {
      actorId: partnerRef.current?.id ?? null,
      actorName: partnerRef.current?.displayName ?? null,
    };
  }, []);
  // Drive-ended catch-up (reconcile/postgres/heartbeat): end-for-all
  // is host-only in a group, so the host is the actor when it is
  // not me; expiry reasons pass their own detail instead.
  const driveEndedActorOpts = useCallback((): {
    actorId: string | null;
    actorName: string | null;
  } => {
    const host = participantsRef.current.find((r) => r.role === 'host');
    if (host && host.userId !== userRef.current?.id) {
      return { actorId: host.userId, actorName: host.displayName };
    }
    return unknownActorOpts();
  }, [unknownActorOpts]);
  // Quiet observations for every other member. The legacy partner's
  // fix time is the max of their roster record and the scalar
  // watermark (pre-roster fixes land only on the scalar); a partner
  // missing from the roster entirely (join not yet converged) is
  // synthesised so their quiet episode still alerts.
  const memberQuietObservations = useCallback(() => {
    const me = userRef.current?.id;
    const partner = partnerRef.current;
    const members = participantsRef.current
      .filter((r) => r.userId !== me)
      .map((r) => ({
        userId: r.userId,
        displayName: r.displayName,
        lastFixAtMs:
          r.userId === partner?.id
            ? Math.max(r.lastFixAt ?? 0, lastPartnerFixAtRef.current) || null
            : r.lastFixAt,
      }));
    if (partner && !members.some((m) => m.userId === partner.id)) {
      members.push({
        userId: partner.id,
        displayName: partner.displayName,
        lastFixAtMs: lastPartnerFixAtRef.current || null,
      });
    }
    return members;
  }, []);
  const checkMembersQuietNow = useCallback(() => {
    presentInterruptions(
      interruptionPolicyRef.current.checkMembersQuiet({
        nowMs: Date.now(),
        foreground: RNAppState.currentState !== 'background',
        members: memberQuietObservations(),
        groupSummary: groupSummaryForNotice,
      })
    );
  }, [presentInterruptions, memberQuietObservations, groupSummaryForNotice]);
  // A fresh fix from one member ends only their quiet episode;
  // other members still quiet are named / keep their aggregate.
  const observeMemberFixRecovery = useCallback(
    (userId: string, displayName?: string | null) => {
      // Hot path (every member fix): no notified episode, no work.
      if (!interruptionPolicyRef.current.hasQuietEpisode(userId)) return;
      const nowMs = Date.now();
      const stillQuiet = memberQuietObservations().filter(
        (m) =>
          m.userId !== userId &&
          m.lastFixAtMs != null &&
          nowMs - m.lastFixAtMs >= PARTNER_QUIET_MS
      );
      presentInterruptions(
        interruptionPolicyRef.current.observeMemberFix({
          userId,
          foreground: RNAppState.currentState !== 'background',
          displayName,
          stillQuiet,
          groupSummary: groupSummaryForNotice,
        })
      );
    },
    [presentInterruptions, memberQuietObservations, groupSummaryForNotice]
  );
  const partnerDisconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Wired in PR #33 (was scaffolded-never-set, audit D3): every fresh
  // partner fix (re)arms this for fixAt + 120s; if it fires, no fix
  // arrived for two minutes and PARTNER_DISCONNECTED finally
  // dispatches instead of the partner looking live forever.
  const schedulePartnerDisconnectCheck = useCallback((fixAt: number) => {
    if (partnerDisconnectTimerRef.current) {
      clearTimeout(partnerDisconnectTimerRef.current);
    }
    const delay = Math.max(0, fixAt + 120_000 - Date.now());
    partnerDisconnectTimerRef.current = setTimeout(() => {
      partnerDisconnectTimerRef.current = null;
      // This timer firing IS the partner-quiet moment (fix + 120s):
      // alert once if backgrounded (policy dedupes per member and
      // aggregates ≥2 quiet into one notice).
      checkMembersQuietNow();
      if (partnerRef.current?.isConnected) {
        dispatch({ type: 'PARTNER_DISCONNECTED' });
      }
    }, delay);
  }, [checkMembersQuietNow]);
  const alwaysAllowRef = useRef(state.alwaysAllowMusic);
  alwaysAllowRef.current = state.alwaysAllowMusic;
  const mutedMusicSendersRef = useRef(state.mutedMusicSenderIds);
  mutedMusicSendersRef.current = state.mutedMusicSenderIds;
  // Phase 3A lease election: last valid tick from the current
  // authority (or the instant playback started under them).
  const lastAuthorityTickAtRef = useRef<number>(0);
  // Tick cadence the current authority announced (T-161).
  const authorityCadenceRef = useRef<{ userId: string; everyMs: unknown } | null>(null);
  const heldLeaseRef = useRef<HeldLease | null>(null);
  // Selector hybrid-start timer for the outgoing handshake.
  const handshakeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Last accepted invite order key, for equal-seq tie-breaking.
  const lastInviteOrderRef = useRef<{ seq: number; senderId: string } | null>(null);
  const destinationSyncRef = useRef<
    Pick<
      AppState,
      'destinationServerVersion' | 'pendingDestination' | 'destinationLastChange'
    >
  >(state);
  destinationSyncRef.current = state;
  const destinationChangesBySenderRef = useRef<Map<string, number[]>>(new Map());
  const destVersionRef = useRef(state.destinationVersion);
  destVersionRef.current = state.destinationVersion;
  // PR-4: last destination-broadcast version accepted FROM THE
  // PARTNER. Broadcast versions are the sender's monotonic clock,
  // so they are only comparable within that sender's sequence —
  // never against the server destination_version (small int) or a
  // locally-set version. Reset per session in setupChannel.
  // Group drives: destination versions are per-sender sequences, so
  // the watermark is a map keyed by sender id (a single scalar made
  // one member's fresh change look stale against another's clock).
  const lastPartnerDestinationVersionRef = useRef<Map<string, number>>(
    new Map()
  );
  const outgoingRouteProposalRef = useRef(state.outgoingRouteProposal);
  outgoingRouteProposalRef.current = state.outgoingRouteProposal;
  // Vote dedupe is per-voter first-wins in the reducer
  // (applyProposalVote); eventId dedupe below covers re-delivery.

  // Processed event ID deduplication set
  const processedEventIds = useRef<Set<string>>(new Set());
  // Deduplicate partner-joined notifications across recurring session row updates/reconnects.
  const partnerJoinNotificationKeysRef = useRef<Set<string>>(new Set());

  // Clock skew, authoritative revision, and tick sequence tracking
  const clockOffsetMsRef = useRef<number>(0);
  const musicRevisionRef = useRef<number>(1);
  musicRevisionRef.current = state.music.revision || 1;
  const musicEventSeqRef = useRef<number>(1);
  musicEventSeqRef.current = state.music.eventSeq || 1;
  const lastReceivedTickSeqRef = useRef<number>(0);
  const localTickSequenceRef = useRef<number>(0);
  const lastTickCorrectionAtRef = useRef<number>(0);
  // When this device last (re)started playback, for the settling
  // drift policy: the first SETTLING_WINDOW_MS converge hard.
  const playbackStartedAtRef = useRef<number>(0);
  // PR #42: true while a rate nudge is applied, so it is reset to
  // 1.0 the moment drift resolves (never leave playback sped up).
  const rateNudgedRef = useRef<boolean>(false);
  const activeSessionIdRef = useRef<string | null>(null);
  activeSessionIdRef.current = state.session?.id || null;
  // R3-6: receive-side vibe/quick-message throttle (burst 3, 1/2s).
  // Group drives: one bucket per sender PLUS the global bucket, so
  // four members vibing at once cannot stack four bursts on the
  // driver, and one spammer cannot starve the others' first vibe.
  const vibeThrottleRef = useRef(createVibeThrottle());
  const vibeThrottleBySenderRef = useRef(
    new Map<string, ReturnType<typeof createVibeThrottle>>()
  );
  const vibeAllowed = useCallback((senderId: string): boolean => {
    let bucket = vibeThrottleBySenderRef.current.get(senderId);
    if (!bucket) {
      bucket = createVibeThrottle();
      vibeThrottleBySenderRef.current.set(senderId, bucket);
    }
    return bucket.allow(Date.now()) && vibeThrottleRef.current.allow(Date.now());
  }, []);

  // Structured sanitized logging for music sync diagnostics
  const logMusicSync = useCallback((event: string, meta: Record<string, unknown>) => {
    // Sanitized: no tokens, no stream URLs, no coordinates
    console.log(`[MusicSyncDiagnostics] ${JSON.stringify({ event, time: Date.now(), ...meta })}`);
  }, []);

  // ── Partner-fix plumbing (broadcast handler + heartbeat poll) ────
  // Watermark of the newest partner fix received over the realtime
  // broadcast. The heartbeat's session_locations poll (the fallback
  // for total broadcast loss) only dispatches when the persisted row
  // is NEWER than this, so the two paths can never fight or rewind
  // the partner marker.
  const lastPartnerFixAtRef = useRef<number>(0);
  // Per-sender clock/order gate for every incoming fix (fixGate.ts).
  const fixGatesRef = useRef<FixGates>(new Map());
  // Local receipt time of each member's last accepted broadcast fix
  // (gates the heartbeat's stored-position poll per member; see
  // networkResilience).
  const fixReceivedAtRef = useRef<Map<string, number>>(new Map());
  // Newest fix from ANY member (group drives): connection quality
  // reads "no fix from anyone" as the half-dead-socket signal, so
  // one quiet member never marks a healthy group link weak.
  const lastAnyMemberFixAtRef = useRef<number>(0);

  // Advance the partner-fix watermark and mirror it into state
  // (partnerLastFixAt) wherever the watermark moves — live broadcast,
  // heartbeat poll, reconcile catch-up — so the drive screen's
  // staleness UI ("Last seen …", dimmed puck) reads one truth.
  const advancePartnerFixWatermark = useCallback((ts: number) => {
    if (!isFinite(ts)) return;
    if (ts > lastPartnerFixAtRef.current) {
      lastPartnerFixAtRef.current = ts;
    }
    dispatch({
      type: 'SET_PARTNER_LAST_FIX_AT',
      payload: lastPartnerFixAtRef.current,
    });
  }, []);

  // ── Connection quality (PR #22) ───────────────────────────────
  // Derived in ONE place from signals that already exist: the
  // realtime channel's subscribe status, the heartbeat's failure
  // streak, and the partner-fix age as a one-way-trouble detector
  // (my socket claims SUBSCRIBED yet nothing has arrived from the
  // partner in >30s — the classic half-dead connection on 4G).
  // Dispatched only when the derived value changes, so a healthy
  // drive pays nothing for this.
  const channelSubscribedRef = useRef(false);
  // PR-2 sync recovery: foreground resync bookkeeping. The heartbeat
  // and reconcile closures live inside setupChannel; these refs let
  // the foreground handler kick the CURRENT session's instances
  // without recreating the channel.
  const lastForegroundResyncAtRef = useRef(0);
  const backgroundedAtRef = useRef<number | null>(null);
  const heartbeatControlRef = useRef<{
    sessionId: string;
    kick: () => void;
  } | null>(null);
  const heartbeatGenerationRef = useRef(0);
  const reconcileRef = useRef<{ sessionId: string; run: () => Promise<void> } | null>(null);
  const heartbeatFailuresRef = useRef(0);
  // Last proven sync success (heartbeat OK / socket SUBSCRIBED /
  // probe OK): anchors the sync-lost 30s clock so detection lag
  // (heartbeat cadence + timeout) does not delay the alert.
  const lastSyncSuccessAtRef = useRef(0);
  const connectionQualityRef = useRef<AppState['connectionQuality']>('live');
  const deriveConnectionQuality = useCallback(() => {
    const subscribed = channelSubscribedRef.current;
    const failures = heartbeatFailuresRef.current;
    let quality: AppState['connectionQuality'] = 'live';
    if (!subscribed && failures >= 2) {
      quality = 'offline';
    } else if (!subscribed || failures >= 1) {
      quality = 'weak';
    } else if (
      partnerRef.current &&
      lastPartnerFixAtRef.current > 0 &&
      Date.now() - Math.max(lastPartnerFixAtRef.current, lastAnyMemberFixAtRef.current) > 30_000
    ) {
      quality = 'weak';
    }
    if (quality !== connectionQualityRef.current) {
      connectionQualityRef.current = quality;
      dispatch({ type: 'SET_CONNECTION_QUALITY', payload: quality });
      // PR #42: weak/offline links broadcast location more sparsely.
      locationService.setLocationCadenceContext({ quality });
    }
    // Own-sync episode tracking for interruption alerts. Healthy =
    // socket subscribed AND heartbeat succeeding; partner-fix age
    // is excluded on purpose (that is partner_quiet's signal).
    // Only inside a drive: pre-drive socket churn is not an alert.
    if (activeSessionIdRef.current) {
      presentInterruption(
        interruptionPolicyRef.current.observeSync({
          nowMs: Date.now(),
          foreground: RNAppState.currentState !== 'background',
          healthy: subscribed && failures === 0,
          lastSuccessAtMs: lastSyncSuccessAtRef.current || null,
          groupSummary: groupSummaryForNotice,
        })
      );
    }
  }, [presentInterruption, groupSummaryForNotice]);

  // Periodic episode check while a drive is live: member-quiet and
  // sync-lost are time-based, and the events that would notice them
  // (fixes, heartbeats) are exactly what stops arriving. Local
  // timer only — zero network. 5s bounds alert latency to ≤5s
  // past each threshold (15s pushed sync-lost to 70-85s total on
  // the emulator); the location FGS keeps this process (and
  // its timers) alive while minimised.
  const checkInterruptionEpisodes = useCallback(() => {
    if (!activeSessionIdRef.current) return;
    const foreground = RNAppState.currentState !== 'background';
    // Every member's quiet episode, aggregated at ≥2 — not just
    // the legacy partner's.
    checkMembersQuietNow();
    presentInterruption(
      interruptionPolicyRef.current.observeSync({
        nowMs: Date.now(),
        foreground,
        healthy:
          channelSubscribedRef.current && heartbeatFailuresRef.current === 0,
        lastSuccessAtMs: lastSyncSuccessAtRef.current || null,
        groupSummary: groupSummaryForNotice,
      })
    );
    // 15-minute lease warning while backgrounded. Foreground the
    // extend prompt owns this (policy suppresses, and does not
    // consume the warning), so no duplicate over the modal.
    const session = sessionRef.current;
    if (session && session.status === 'active') {
      const end = driveEndInfo(session, Date.now());
      presentInterruption(
        interruptionPolicyRef.current.checkLeaseExpiring({
          nowMs: Date.now(),
          foreground,
          endsAtMs: end?.endsAtMs ?? null,
          endsAtLabel: end ? clockLabel(end.endsAtMs) : null,
        })
      );
    }
  }, [presentInterruption, checkMembersQuietNow, groupSummaryForNotice]);

  // GPS-weak tracking: when the current coarse streak began, and
  // whether the weak state has already been published to state.
  const gpsWeakSinceRef = useRef<number | null>(null);
  const gpsWeakRef = useRef(false);
  // Accuracy-aware smoothers feeding ONLY the proximity computation
  // (see utils/proximitySmoothing): raw fixes still drive the map
  // markers and navigation; the quoted distance stops swinging
  // 60m → 10m while both phones sit on the same table.
  const myProximitySmootherRef = useRef<PositionSmoother | null>(null);
  if (!myProximitySmootherRef.current) {
    myProximitySmootherRef.current = createPositionSmoother();
  }
  const partnerProximitySmootherRef = useRef<PositionSmoother | null>(null);
  if (!partnerProximitySmootherRef.current) {
    partnerProximitySmootherRef.current = createPositionSmoother();
  }
  // Session id location tracking was started for by the reactive
  // lifecycle effect below — its "already running" marker, so state
  // churn (partner rename convergence, lifecycle updates) never
  // re-starts the watcher.
  const trackingSessionRef = useRef<string | null>(null);
  // Whether the running watcher is SHARING (partner present) or
  // local-only (waiting solo). The lifecycle effect upgrades
  // local → sharing the moment a partner lands in state.
  const trackingSharingRef = useRef(false);
  // Last proximity dispatched from either fix path, so my-fix
  // recomputation only dispatches on a material change.
  const lastProximityRef = useRef<ProximityData | null>(null);
  // My broadcast cadence follows the NEAREST driver, whoever joined
  // first: approaching member 3 tightens it like approaching the
  // partner does. Local math over at most four records.
  const pushCadenceGap = useCallback(
    (latest: { userId: string | null; gapM: number } | null) => {
      const gapM = nearestGapMeters(
        myProximitySmootherRef.current?.current() ?? myLocationRef.current,
        otherParticipants(participantsRef.current, userRef.current?.id),
        latest
      );
      if (gapM !== null) {
        locationService.setLocationCadenceContext({ partnerGapM: gapM });
      }
    },
    []
  );

  // Own fixes feed the proximity smoother on their way into state.
  // The map/navigation keep consuming the raw state value; only the
  // distance math reads the smoothed copy.
  const handleMyLocationUpdate = useCallback((coords: locationService.RichCoords) => {
    // GPS honesty (PR #22): this callback is the single observation
    // point every own fix flows through (watcher + one-shot). A fix
    // that stays coarse (>50m) for ~15s means weak satellite
    // geometry — publish gpsWeak so the drive screen can label my
    // position approximate. One good fix (≤50m) clears it at once;
    // a fix with unknown accuracy leaves the state untouched so it
    // can't flap on missing data.
    const acc = coords.accuracy;
    if (typeof acc === 'number' && isFinite(acc)) {
      if (acc > GPS_WEAK_ACCURACY_METERS) {
        if (gpsWeakSinceRef.current == null) gpsWeakSinceRef.current = Date.now();
        if (
          !gpsWeakRef.current &&
          Date.now() - gpsWeakSinceRef.current >= GPS_WEAK_SUSTAIN_MS
        ) {
          gpsWeakRef.current = true;
          dispatch({ type: 'SET_GPS_WEAK', payload: true });
        }
      } else {
        gpsWeakSinceRef.current = null;
        if (gpsWeakRef.current) {
          gpsWeakRef.current = false;
          dispatch({ type: 'SET_GPS_WEAK', payload: false });
        }
      }
    }
    const smoothedMine = myProximitySmootherRef.current?.push({
      latitude: coords.latitude,
      longitude: coords.longitude,
      accuracy: coords.accuracy,
    });
    dispatch({ type: 'SET_MY_LOCATION', payload: coords });
    // Distance-to-partner must move when I move, not only when the
    // partner's next fix lands: a parked partner broadcasts every
    // 15s (far: 8s), so driving toward them used to leave the
    // quoted distance, the meet arrival latch and the broadcast
    // cadence gap frozen between their fixes. Recompute from the
    // smoothed points; dispatch only on a material change (≥5m,
    // direction/nearby flip) so the 1Hz navigation fix rate does
    // not double the dispatch rate. Zero network — local math.
    const smoothedPartner = partnerProximitySmootherRef.current?.current();
    let partnerGap: { userId: string | null; gapM: number } | null = null;
    if (smoothedMine && smoothedPartner && partnerRef.current?.location) {
      const proximity = calculateProximity(
        smoothedMine.latitude,
        smoothedMine.longitude,
        smoothedPartner.latitude,
        smoothedPartner.longitude
      );
      partnerGap = {
        userId: partnerRef.current.id,
        gapM: proximity.distanceMeters,
      };
      const last = lastProximityRef.current;
      if (
        !last ||
        Math.abs(proximity.distanceMeters - last.distanceMeters) >= 5 ||
        proximity.direction !== last.direction ||
        proximity.isNearby !== last.isNearby
      ) {
        lastProximityRef.current = proximity;
        dispatch({ type: 'SET_PARTNER_PROXIMITY', payload: proximity });
      }
    }
    pushCadenceGap(partnerGap);
  }, [pushCadenceGap]);

  // Single entry point for an incoming partner fix (live broadcast or
  // heartbeat poll): smooth both ends, compute proximity from the
  // smoothed positions, and dispatch once. Falls back to raw positions
  // whenever a smoother has nothing yet.
  const applyPartnerFix = useCallback(
    (
      latitude: number,
      longitude: number,
      opts?: {
        mocked?: boolean;
        accuracy?: number | null;
        fixAt?: number;
        speedMps?: number | null;
        headingDeg?: number | null;
      }
    ) => {
      const smoothedPartner = partnerProximitySmootherRef.current?.push({
        latitude,
        longitude,
        accuracy: opts?.accuracy,
      });
      const partnerPoint = smoothedPartner ?? { latitude, longitude };
      const smoothedMine = myProximitySmootherRef.current?.current();
      const myPoint = smoothedMine ?? myLocationRef.current;
      const proximity = myPoint
        ? calculateProximity(
            myPoint.latitude,
            myPoint.longitude,
            partnerPoint.latitude,
            partnerPoint.longitude
          )
        : undefined;
      dispatch({
        type: 'SET_PARTNER_LOCATION',
        payload: {
          latitude,
          longitude,
          proximity,
          ...(typeof opts?.mocked === 'boolean' ? { mocked: opts.mocked } : null),
          ...(typeof opts?.fixAt === 'number' ? { fixAt: opts.fixAt } : null),
          speedMps: opts?.speedMps ?? null,
          headingDeg: opts?.headingDeg ?? null,
          accuracyM: opts?.accuracy ?? null,
        },
      });
      // PR #42: partner gap drives my broadcast cadence.
      if (proximity) {
        lastProximityRef.current = proximity;
        pushCadenceGap({
          userId: partnerRef.current?.id ?? null,
          gapM: proximity.distanceMeters,
        });
      }
      // A fresh partner fix is positive evidence the pipe works —
      // it can clear the fix-age flavour of 'weak' immediately
      // instead of waiting for the next heartbeat to notice.
      deriveConnectionQuality();
      // Recovery notice if a quiet alert went out — only for a
      // genuinely fresh fix, never for an old seed row. Ends only
      // this member's episode; others still quiet keep theirs.
      const fixAt = typeof opts?.fixAt === 'number' ? opts.fixAt : Date.now();
      if (Date.now() - fixAt < PARTNER_QUIET_MS) {
        observeMemberFixRecovery(
          partnerRef.current?.id ?? '__legacy_partner__',
          partnerRef.current?.displayName
        );
      }
    },
    [deriveConnectionQuality, observeMemberFixRecovery]
  );

  // Group drives: a fix from a non-legacy member lands on their own
  // roster record only — it must never touch the partner slot (four
  // streams writing one slot is what made the puck teleport in the
  // plan audit). Proximity is computed against my smoothed point;
  // the reducer's per-member watermark drops stale catch-up rows.
  const applyMemberFix = useCallback(
    (
      userId: string,
      latitude: number,
      longitude: number,
      opts?: {
        mocked?: boolean;
        accuracy?: number | null;
        fixAt?: number;
        speedMps?: number | null;
        headingDeg?: number | null;
      }
    ) => {
      const fixAt = typeof opts?.fixAt === 'number' ? opts.fixAt : Date.now();
      if (fixAt > lastAnyMemberFixAtRef.current) {
        lastAnyMemberFixAtRef.current = fixAt;
      }
      const smoothedMine = myProximitySmootherRef.current?.current();
      const myPoint = smoothedMine ?? myLocationRef.current;
      const proximity = myPoint
        ? calculateProximity(
            myPoint.latitude,
            myPoint.longitude,
            latitude,
            longitude
          )
        : null;
      dispatch({
        type: 'SET_PARTICIPANT_LOCATION',
        payload: {
          userId,
          latitude,
          longitude,
          fixAt,
          proximity,
          ...(typeof opts?.mocked === 'boolean'
            ? { mocked: opts.mocked }
            : null),
          speedMps: opts?.speedMps ?? null,
          headingDeg: opts?.headingDeg ?? null,
          accuracyM: opts?.accuracy ?? null,
        },
      });
      if (proximity) {
        pushCadenceGap({ userId, gapM: proximity.distanceMeters });
      }
      // Recovery notice if this member's quiet alert went out —
      // fresh fixes only, never an old catch-up row.
      if (Date.now() - fixAt < PARTNER_QUIET_MS) {
        observeMemberFixRecovery(
          userId,
          participantsRef.current.find((r) => r.userId === userId)
            ?.displayName
        );
      }
      deriveConnectionQuality();
    },
    [deriveConnectionQuality, observeMemberFixRecovery]
  );

  // Expose the pending invite's accept/dismiss to components. Accept is
  // one-shot: the closure is consumed when invoked so a double-tap on
  // the join card can't run the prepare handshake twice (executeAccept
  // also re-checks pendingInviteRef). Dismiss invalidates the invite
  // exactly like the notification's DISMISS action.
  useEffect(() => {
    registerPendingInviteHandlers({
      accept: () => {
        const accept = pendingAcceptRef.current;
        pendingAcceptRef.current = null;
        if (accept) accept();
      },
      dismiss: () => {
        pendingInviteRef.current = null;
        pendingAcceptRef.current = null;
        dispatch({ type: 'SET_PENDING_INVITE', payload: null });
      },
    });
    return () => registerPendingInviteHandlers(null);
  }, []);

  // (sharedClockOffsetMs mirror lives at module level below the provider —
  // see getClockOffsetMs — so UI components can compute server time too.)

  // Clock synchronization with server (NTP-style skew estimation).
  // Multi-sample: the previous single sample was taken before authFetch's
  // token work, so local auth time was counted as network RTT and half of
  // it polluted the offset — and it was never refreshed. Now: first sample
  // is a warm-up (absorbs token fetch), then we keep the minimum-RTT
  // sample of the rest, which is the least-queued, most symmetric one.
  const lastClockSyncAtRef = useRef<number>(0);
  const lastClockRttMsRef = useRef<number | null>(null);
  // PR #42: sliding window of 8 clock samples, min-delay pick
  // (Jellyfin SyncPlay pattern) + jitter estimate for start margins
  // and drift dead-bands. Samples accumulate across the 90s refresh
  // interval, so the window is warm when a start needs it.
  const clockEstimatorRef = useRef<ClockOffsetEstimator | null>(null);
  if (!clockEstimatorRef.current) {
    clockEstimatorRef.current = new ClockOffsetEstimator();
  }
  const clockJitterMsRef = useRef<number>(0);
  // Single-flight: channel setup, reconnect storms and the refresh
  // timer used to stack overlapping 3-request syncs.
  const clockSyncInFlightRef = useRef<Promise<void> | null>(null);
  const syncServerClock = useCallback(async (sessionId: string) => {
    if (clockSyncInFlightRef.current) return clockSyncInFlightRef.current;
    const takeSample = async (): Promise<{ rtt: number; offset: number } | null> => {
      try {
        // The server's receive/send stamps remove its own processing
        // (token verify + membership query) from the RTT
        // (clockSampleFromExchange); local token work is near zero once
        // the token is memoised, and the first sync's warm-up absorbs it.
        const t0 = Date.now();
        const res = await authFetch(`/api/sessions/${sessionId}/time`, {
          timeoutMs: TIMEOUT_BUDGETS_MS.clockSample,
        });
        const t3 = Date.now();
        if (!res.ok) return null;
        const data = (await res.json()) as { serverTimestamp: number; serverReceivedAt?: number };
        const sample = clockSampleFromExchange({
          t0,
          t3,
          serverSentAtMs: data.serverTimestamp,
          serverReceivedAtMs: data.serverReceivedAt,
        });
        return sample ? { rtt: sample.rttMs, offset: sample.offsetMs } : null;
      } catch (err) {
        console.warn('[MusicSync] Clock sync error:', err);
        return null;
      }
    };
    // Warm-up sample first (absorbs token fetch / cold function), then
    // the two measured samples race in PARALLEL into the estimator
    // window (PR #42): the minimum-RTT sample across the last 8 wins,
    // and the window spread gives a jitter estimate. Same round-trip
    // count as before — no extra requests, no extra quota.
    const run = async () => {
    const estimator = clockEstimatorRef.current!;
    // Warm-up + 2 samples only while the window is empty; afterwards
    // one sample tops up the 8-sample window (was 3 requests per sync).
    const plan = clockSamplesNeeded(estimator.size);
    if (plan.warmUp) await takeSample();
    const samples = await Promise.all(
      Array.from({ length: plan.measured }, () => takeSample())
    );
    for (const sample of samples) {
      if (sample) {
        estimator.add({
          rttMs: sample.rtt,
          offsetMs: sample.offset,
          atMs: Date.now(),
        });
      }
    }
    const best = estimator.best();
    if (best) {
      clockOffsetMsRef.current = best.offsetMs;
      sharedClockOffsetMs = best.offsetMs;
      lastClockSyncAtRef.current = Date.now();
      lastClockRttMsRef.current = best.rttMs;
      clockJitterMsRef.current = estimator.jitterMs();
      sharedClockQuality = { rttMs: best.rttMs, jitterMs: clockJitterMsRef.current };
      logMusicSync('clock_synced', {
        rtt: best.rttMs,
        clockOffsetMs: best.offsetMs,
        jitterMs: clockJitterMsRef.current,
        window: estimator.size,
      });
    }
    };
    clockSyncInFlightRef.current = run().finally(() => {
      clockSyncInFlightRef.current = null;
    });
    return clockSyncInFlightRef.current;
  }, [logMusicSync]);

  // Scheduled-start clock freshness (PR #35): only a missing or
  // >5min-old offset blocks the start for a re-sync. The old >30s
  // rule made most starts pay two serial sample round-trips inside
  // the music_ready handler — felt delay, not skew protection (the
  // 90s background interval keeps the offset fresh; drift over
  // minutes is tens of ms, far under the start margin).
  const ensureFreshClock = useCallback(async (sessionId: string) => {
    if (!clockOffsetUsable(lastClockSyncAtRef.current, Date.now())) {
      await syncServerClock(sessionId);
    }
  }, [syncServerClock]);

  // Persists authoritative playback state snapshot to backend
  const musicSaverRef = useRef<ReturnType<typeof createMusicStateSaver> | null>(null);
  if (!musicSaverRef.current) {
    musicSaverRef.current = createMusicStateSaver({
      currentSeq: () => musicEventSeqRef.current,
      post: async (body, sessionId) => {
        const res = await authFetch(`/api/sessions/${sessionId}/music-state`, {
          method: 'POST',
          timeoutMs: TIMEOUT_BUDGETS_MS.musicStatePersist,
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => null);
        return {
          status: res.status,
          revision: data?.state?.revision,
          code: data?.code,
          currentRevision: data?.currentRevision,
        };
      },
    });
  }
  const persistAuthoritativeMusicState = useCallback(async (sessionId: string, stateUpdate: MusicSave) => {
    try {
      await musicSaverRef.current?.save(sessionId, stateUpdate);
    } catch (err) {
      console.warn('[MusicSync] State snapshot persistence error:', err);
    }
  }, []);

  const [destModalOpenFn, setDestModalOpenFn] = useState<(() => void) | null>(null);
  const openDestinationModal = useCallback(() => {
    destModalOpenFn?.();
  }, [destModalOpenFn]);

  // ── Load persisted Always Allow preference ────────────────────
  useEffect(() => {
    AsyncStorage.getItem(MUTED_MUSIC_SENDERS_KEY)
      .then((val) => {
        dispatch({
          type: 'SET_MUTED_MUSIC_SENDERS',
          payload: parseMutedSenders(val),
        });
      })
      .catch(() => {});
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
  // Start-up identity lives in services/authBootstrap.ts: retries on
  // anything transient, mints only when no identity exists.
  useEffect(() => {
    let mounted = true;
    const stop = startAuthBootstrap({
      resolveIdentity,
      mintIdentity,
      onAuthChange: (cb) => {
        const { data } = supabase.auth.onAuthStateChange((event, session) =>
          cb(event, session?.user?.id ?? null)
        );
        return () => data.subscription.unsubscribe();
      },
      onUser: (id) => {
        // Fires immediately: the display name is only needed when
        // creating/joining a drive, so it is patched in when it lands
        // instead of gating every cold start on a round-trip.
        dispatch({ type: 'AUTH_READY', payload: { id, displayName: '' } });
        void (async () => {
          try {
            const { data: userData } = await supabase
              .from('users')
              .select('display_name')
              .eq('id', id)
              .maybeSingle();
            const name = userData?.display_name ?? '';
            if (mounted && name && userRef.current?.id === id) {
              dispatch({ type: 'SET_USER', payload: { id, displayName: name } });
            }
          } catch {
            // Name stays blank until the user sets it at drive setup.
          }
        })();
      },
      onUnavailable: () => dispatch({ type: 'AUTH_READY', payload: null }),
    });
    return () => {
      mounted = false;
      stop();
    };
  }, []);

  // ── Configure Audio Session ───────────────────────────────────
  useEffect(() => {
    audioService.configureAudioSession().catch(console.warn);
  }, []);

  // The location watcher resolves the live channel through this provider at
  // send time, so channel recreation never restarts the GPS watcher.
  useEffect(() => {
    locationService.setChannelProvider(() => channelRef.current);
    return () => locationService.setChannelProvider(null);
  }, []);

  // ── Setup Realtime Channel ────────────────────────────────────
  // Self-reference so the stale-channel recovery path inside
  // setupChannel can retry once the poisoned channel has been removed
  // (setupChannel cannot name itself inside its own useCallback body).
  const setupChannelRef = useRef<
    ((sessionId: string, userId: string) => RealtimeChannel | null) | null
  >(null);

  const setupChannel = useCallback(
    (sessionId: string, userId: string) => {
      // Same session already has a live channel: reuse it. Recreating the
      // channel object churned every consumer keyed on its identity (the
      // creator's start flow used to call this twice per button press).
      if (channelRef.current && activeSessionIdRef.current === sessionId) {
        return channelRef.current;
      }

      if (channelRef.current) {
        supabase.removeChannel(channelRef.current);
        channelRef.current = null;
        setActiveChannel(null);
      }

      // Drop any channel supabase still holds for this session's topic
      // that is not ours (left behind by a provider remount or a fast
      // recovery re-entry whose removeChannel had not finished).
      // supabase.channel() returns the EXISTING instance for a topic,
      // and a still-subscribed instance throws when postgres_changes
      // callbacks are added to it — the containment below handles the
      // case where this removal has not landed yet.
      for (const existing of supabase.getChannels()) {
        if (existing.topic === `realtime:session:${sessionId}`) {
          void supabase.removeChannel(existing);
        }
      }

      // Cancel any pending start timers on channel reset
      if (scheduledStartTimerRef.current) {
        clearTimeout(scheduledStartTimerRef.current);
        scheduledStartTimerRef.current = null;
      }
      pendingInviteRef.current = null;
      pendingAcceptRef.current = null;
      clearOutgoingHandshake();
      if (handshakeTimerRef.current) {
        clearTimeout(handshakeTimerRef.current);
        handshakeTimerRef.current = null;
      }
      lastInviteOrderRef.current = null;
      lastAuthorityTickAtRef.current = 0;
      lastPartnerDestinationVersionRef.current = new Map();
      destinationChangesBySenderRef.current = new Map();
      dispatch({ type: 'SET_PENDING_INVITE', payload: null });

      const channel = supabase.channel(`session:${sessionId}`, {
        // Private channel: Realtime Authorization (RLS policies on
        // realtime.messages, see the 20261203 security migration)
        // restricts subscribe/broadcast on session:* topics to the
        // session's two participants. On a public channel anyone with
        // the session UUID + the app's public key could read the raw
        // GPS broadcast and inject forged partner events.
        config: { broadcast: { self: false }, private: true },
      });

      activeSessionIdRef.current = sessionId;
      syncServerClock(sessionId);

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

      // ── Partner sender binding (audit F7, group roster Phase 2) ──
      // Every broadcast handler verifies the payload's sender id is
      // a roster member — not merely "not me". Payload sender ids
      // are self-asserted, so this is defence-in-depth behind the
      // realtime.messages RLS (which restricts the channel to the
      // session's participants): it stops a participant forging
      // events that claim to come from ANOTHER participant (e.g.
      // the proposer forging route_decision acceptance), and it
      // fails CLOSED while membership is not yet known — previously
      // location_update adopted any non-self fix as the partner's
      // in exactly that window. The legacy partner id is honoured
      // during the pre-roster window (join broadcast lands before
      // the first participants[] payload); a non-legacy member's
      // events wait for the roster, which converges via reconcile/
      // heartbeat. partner_joined is the one exception (the joiner
      // is by definition not known yet; reconcile verifies against
      // server truth).
      const isFromPartner = (senderId: unknown): boolean => {
        if (isRosterSender(rosterSenderSetRef.current, senderId, userRef.current?.id)) {
          return true;
        }
        const partnerId = partnerRef.current?.id;
        return !!partnerId && typeof senderId === 'string' && senderId === partnerId;
      };
      const isFromParticipant = isFromPartner;

      // Roster record for a sender-bound id. Display name/colour
      // for vibes, proposals and destination attribution derive
      // from the roster — never the payload's self-asserted name,
      // so a member cannot impersonate another member's identity
      // in the UI (payload ids are already roster-bound above).
      const rosterRecordFor = (senderId: unknown) =>
        typeof senderId === 'string'
          ? participantsRef.current.find((r) => r.userId === senderId) ?? null
          : null;
      const rosterNameFor = (senderId: unknown, fallback: string): string =>
        rosterRecordFor(senderId)?.displayName ||
        (partnerRef.current?.id === senderId
          ? partnerRef.current?.displayName ?? fallback
          : fallback);

      // Announce my Pro expiry so a free partner gets Pro features
      // for this drive. No-op when I am not Pro (nothing to grant);
      // test-unlock builds announce a bounded 7-day grant so the
      // partner flow is testable before Play products exist.
      const announceProStatus = (ch: RealtimeChannel, opts?: { force?: boolean }) => {
        // Dedupe reconnect storms unless forced (e.g. a partner just joined
        // within 60s of the creator subscribing).
        const nowMs = Date.now();
        if (!opts?.force && nowMs - lastProAnnounceRef.current < 60 * 1000) return;
        lastProAnnounceRef.current = nowMs;
        void getProEntitlement()
          .then((ent) => {
            if (!ent.isPro || !userRef.current?.id) return;
            // Cap at 48h: the grant only needs to cover this drive,
            // and the partner never learns my exact expiry date.
            // Re-announced on reconnect and every 12h (below).
            const capMs = Date.now() + 48 * 60 * 60 * 1000;
            const expiresAtMs = Math.min(ent.expiresAtMs ?? capMs, capMs);
            return ch.send({
              type: 'broadcast',
              event: 'pro_status',
              payload: { sourceUserId: userRef.current.id, expiresAtMs },
            });
          })
          .catch(() => {});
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
          mocked?: boolean;
        };
        // Strictly boolean: only an explicit true marks the fix as a
        // mock/test location; anything else (absent, malformed) is a
        // normal fix.
        const partnerMocked = (payload as { mocked?: unknown }).mocked === true;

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

        // Sender must be a roster member. Broadcast channels are not
        // access-controlled by the backend alone, so a payload from any
        // other user id (forged or stray) is dropped here — previously
        // any non-self id was rendered as the partner's live position.
        if (!isFromPartner(senderUserId)) {
          return;
        }
        const fixTimestamp = (payload as { timestamp?: unknown }).timestamp;
        const rawAccuracy = (payload as { accuracy?: unknown }).accuracy;
        const accuracy =
          typeof rawAccuracy === 'number' && isFinite(rawAccuracy) && rawAccuracy >= 0
            ? rawAccuracy
            : null;
        const rawSpeed = (payload as { speed?: unknown }).speed;
        const rawHeading = (payload as { heading?: unknown }).heading;
        // Late, duplicate or future-dated fixes never move the puck or
        // the freshness clock — and never hold back the stored-row
        // poll, which is why receipt is stamped only after this.
        const fixAt = admitFix(
          fixGatesRef.current,
          senderUserId as string,
          fixTimestamp,
          Date.now(),
          true
        );
        if (fixAt === null) return;
        fixReceivedAtRef.current.set(senderUserId as string, Date.now());
        const speedMps =
          typeof rawSpeed === 'number' && isFinite(rawSpeed) && rawSpeed >= 0 && rawSpeed <= 70
            ? rawSpeed
            : null;
        const headingDeg =
          typeof rawHeading === 'number' && isFinite(rawHeading)
            ? ((rawHeading % 360) + 360) % 360
            : null;

        // The legacy partner keeps the exact 2-driver path (smoother,
        // watermark, disconnect timer, interruption policy). Any
        // other member's fix lands on their own roster record only.
        if (senderUserId !== partnerRef.current?.id) {
          applyMemberFix(senderUserId as string, partLat, partLng, {
            mocked: partnerMocked,
            accuracy,
            fixAt,
            speedMps,
            headingDeg,
          });
          return;
        }

        // Advance the broadcast watermark first: the heartbeat poll
        // compares the persisted row against this and stays out of
        // the way while broadcasts are flowing. The helper also
        // mirrors the watermark into state for the staleness UI.
        advancePartnerFixWatermark(fixAt);
        if (fixAt > lastAnyMemberFixAtRef.current) {
          lastAnyMemberFixAtRef.current = fixAt;
        }
        applyPartnerFix(partLat, partLng, {
          mocked: partnerMocked,
          accuracy,
          fixAt,
          speedMps,
          headingDeg,
        });
        schedulePartnerDisconnectCheck(fixAt);
      });

      // ── destination_set (the one destination event; the old
      // destination_changed copy-paste handler was dead — PR #33) ──
      channel.on(
        'broadcast',
        { event: 'destination_set' },
        ({ payload }: { payload: any }) => {
          if (!payload) return;

          const { userName, sourceUserId } = payload;
          if (!isFromPartner(sourceUserId)) return;
          const destination = parseDestination(payload.destination);
          if (!destination) return;
          if (isDuplicate(payload.eventId)) return;
          // PR-4 monotonic receive: a queued/duplicate flush older
          // than the last accepted partner change must not
          // resurrect a superseded destination.
          if (
            isStaleDestinationVersion(
              payload.version,
              lastPartnerDestinationVersionRef.current.get(sourceUserId) ?? 0
            )
          ) {
            return;
          }
          lastPartnerDestinationVersionRef.current.set(
            sourceUserId,
            advanceDestinationVersion(
              lastPartnerDestinationVersionRef.current.get(sourceUserId) ?? 0,
              payload.version
            )
          );

          // Shared-drive semantics: anyone may change the shared
          // destination and it applies to everyone. Always apply
          // and notify with attribution (roster name, not the
          // payload's). Identical re-broadcasts (e.g. creator
          // re-sends on every reconnect) apply silently.
          const current = myDestinationRef.current;
          if (sameDestination(current, destination)) return;
          const verdict = admitDestinationChange({
            senderId: sourceUserId,
            serverVersion: payload.serverVersion,
            knownServerVersion: destinationSyncRef.current.destinationServerVersion,
            lastChange: destinationSyncRef.current.destinationLastChange,
            recentBySender: destinationChangesBySenderRef.current,
            nowMs: Date.now(),
          });
          if (!verdict.ok) return;
          const setterName = rosterNameFor(sourceUserId, userName || 'Driver');

          dispatch({
            type: 'SET_MY_DESTINATION',
            payload: {
              destination,
              version: payload.version,
              serverVersion: verdict.serverVersion,
              lastChange: {
                userId: sourceUserId,
                displayName: setterName,
                atMs: Date.now(),
                kind: 'set' as const,
              },
            },
          });
          notify({
            id: payload.eventId || `dest-${Date.now()}`,
            type: 'destination',
            priority: 'normal',
            title: current ? 'Destination Updated' : 'Destination Set',
            message: `${setterName} set the shared destination to ${destination.name}`,
            duration: 4000,
          });
          interruptionEvent(
            'destination_changed',
            destination.name,
            payload.eventId || `dest:${destination.lat},${destination.lng}`,
            { actorId: sourceUserId, actorName: setterName }
          );
        }
      );

      channel.on(
        'broadcast',
        { event: 'destination_cleared' },
        ({ payload }: { payload: any }) => {
          if (!payload) return;
          const { userName, sourceUserId } = payload;
          if (!isFromPartner(sourceUserId)) return;
          if (isDuplicate(payload.eventId)) return;
          // PR-4: same monotonic gate as destination_set. The
          // watermark advances even when there is nothing to clear,
          // so a stale set flushed after this clear stays dropped.
          if (
            isStaleDestinationVersion(
              payload.version,
              lastPartnerDestinationVersionRef.current.get(sourceUserId) ?? 0
            )
          ) {
            return;
          }
          lastPartnerDestinationVersionRef.current.set(
            sourceUserId,
            advanceDestinationVersion(
              lastPartnerDestinationVersionRef.current.get(sourceUserId) ?? 0,
              payload.version
            )
          );
          if (!myDestinationRef.current) return;
          const verdict = admitDestinationChange({
            senderId: sourceUserId,
            serverVersion: payload.serverVersion,
            knownServerVersion: destinationSyncRef.current.destinationServerVersion,
            lastChange: destinationSyncRef.current.destinationLastChange,
            recentBySender: destinationChangesBySenderRef.current,
            nowMs: Date.now(),
          });
          if (!verdict.ok) return;
          const clearerName = rosterNameFor(sourceUserId, userName || 'Driver');

          // Auto-apply + notify, consistent with set/change above.
          dispatch({
            type: 'SET_MY_DESTINATION',
            payload: {
              destination: null,
              version: payload.version,
              serverVersion: verdict.serverVersion,
              lastChange: {
                userId: sourceUserId,
                displayName: clearerName,
                atMs: Date.now(),
                kind: 'cleared' as const,
              },
            },
          });
          notify({
            id: payload.eventId || `dest-clr-${Date.now()}`,
            type: 'destination',
            priority: 'normal',
            title: 'Destination Cleared',
            message: `${clearerName} cleared the shared destination`,
            duration: 4000,
          });
          interruptionEvent(
            'destination_changed',
            'destination cleared',
            payload.eventId || `dest-clr:${Date.now()}`,
            { actorId: sourceUserId, actorName: clearerName }
          );
        }
      );

      // ── STRICT MUSIC HANDSHAKE PROTOCOL ───────────────────────
      // Step 1: Receiver receives music_invite from Sender
      channel.on(
        'broadcast',
        { event: 'music_invite' },
        async ({ payload }: { payload: any }) => {
          if (!payload || isDuplicate(payload.eventId)) return;
          const {
            eventId,
            song: rawSong,
            userName,
            sourceUserId,
            audioUrl: suppliedUrl,
            eventSeq,
            pathSwitch,
            forcedSafePath,
          } = payload;
          if (!isFromPartner(sourceUserId) || !rawSong || !rawSong.id) return;
          // Audit R2-1/R2-2/R2-7: partner-supplied identifiers are
          // untrusted input into native/WebView sinks (youtubeVideoId
          // → iframe script interpolation, Spotify uri → Connect
          // control, thumbnail → auto-fetched beacon). Validate the
          // track identity strictly for its source and strip the
          // rest; a malformed identity rejects the invite outright.
          const cleanSong = sanitizePartnerSong(rawSong);
          if (!cleanSong) {
            console.warn('[music] invite rejected: malformed partner track identity');
            return;
          }
          const song = { ...cleanSong, addedByUserId: String(sourceUserId) };
          // A background-safe migration invite (PR #23): the sender
          // is keeping THIS song alive across a backgrounding, not
          // proposing a new one. Both flags must be present — a lone
          // or malformed flag is treated as a normal invite.
          const isPathSwitch = pathSwitch === true && forcedSafePath === true;

          if (typeof eventSeq === 'number') {
            if (eventSeq < musicEventSeqRef.current) {
              logMusicSync('music_invite dropped stale sequence', {
                incoming: eventSeq,
                current: musicEventSeqRef.current,
              });
              return;
            }
            // Equal-seq selects minted in the same instant by two
            // members: sender id tie-breaks so every device keeps
            // the same winner regardless of arrival order (Phase
            // 3A deterministic ordering; see groupSync).
            const own = outgoingHandshake();
            const orderBaseline =
              own && own.eventId !== eventId && typeof own.eventSeq === 'number'
                ? { seq: own.eventSeq, senderId: own.selectorUserId ?? '' }
                : lastInviteOrderRef.current;
            if (
              orderBaseline &&
              eventSeq === orderBaseline.seq &&
              !musicOrderSupersedes(
                { seq: eventSeq, senderId: String(sourceUserId) },
                orderBaseline
              )
            ) {
              logMusicSync('music_invite dropped equal-seq tie-break', {
                incoming: eventSeq,
              });
              return;
            }
            musicEventSeqRef.current = eventSeq;
            dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: eventSeq });
            lastInviteOrderRef.current = {
              seq: eventSeq,
              senderId: String(sourceUserId),
            };
          }
          // A newer select from another member supersedes my own
          // outgoing handshake: I stop being selector/authority for
          // the old event the moment I accept theirs below.
          if (outgoingHandshake() && outgoingHandshake()?.eventId !== eventId) {
            clearOutgoingHandshake();
            if (handshakeTimerRef.current) {
              clearTimeout(handshakeTimerRef.current);
              handshakeTimerRef.current = null;
            }
          }

          // Invalidate any older scheduled start or preload timers
          if (scheduledStartTimerRef.current) {
            clearTimeout(scheduledStartTimerRef.current);
            scheduledStartTimerRef.current = null;
          }
          pendingInviteRef.current = eventId;

          // PR #40: after music_ready is sent, arm the watchdog.
          // Halfway: re-send ready once (lost-ready recovery).
          // At budget: start locally — the sender's solo fallback
          // means it is playing too, and its ticks resync us.
          // Cleared by music_start_at / pause / a newer invite.
          const armReceiverWatchdog = (
            readyPayload: Record<string, unknown>,
            songId: string,
            songTitle: string
          ) => {
            clearReceiverWatchdog();
            const { resendReadyAtMs, localStartAtMs } = handshakeWatchdogMs(
              connectionQualityRef.current
            );
            const stillWaiting = () =>
              pendingInviteRef.current === eventId &&
              musicRef.current.currentSong?.id === songId &&
              !musicRef.current.isPlaying;
            const resendTimer = setTimeout(() => {
              if (!stillWaiting()) return;
              channel
                .send({ type: 'broadcast', event: 'music_ready', payload: readyPayload })
                .catch(() => {});
            }, resendReadyAtMs);
            const startTimer = setTimeout(async () => {
              if (!stillWaiting()) return;
              const active = audioService.getActiveTrack();
              if (!active || active.songId !== songId || active.status === 'error') return;
              const started = await audioService.playPreparedAudio(
                songId,
                musicRef.current.positionMs || 0
              );
              if (!started || !stillWaiting()) return;
              pendingInviteRef.current = null;
              pendingAcceptRef.current = null;
              dispatch({ type: 'SET_PENDING_INVITE', payload: null });
              // Watchdog start must install the event + lease
              // holder, or the authority's ticks are rejected
              // forever (activeEventId/authority mismatch) and this
              // device drifts unsynced for the whole song.
              dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
              dispatch({ type: 'SET_TICK_AUTHORITY', payload: sourceUserId });
              lastAuthorityTickAtRef.current = Date.now();
              dispatch({ type: 'SET_PLAYING', payload: true });
              dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
              notify({
                id: `music-watchdog-${Date.now()}`,
                type: 'music',
                priority: 'normal',
                title: 'Playing on Your Device',
                message: `Weak connection — "${songTitle}" started here and will sync up with the group.`,
                duration: 5000,
              });
            }, localStartAtMs);
            receiverWatchdogRef.current = { eventId, timers: [resendTimer, startTimer] };
          };

          // Tell the selector this device will not ready, so the
          // group start stops waiting for it (hybrid start). Old
          // selectors ignore the unknown event.
          const sendMusicDeclined = (reason: string) => {
            channel
              .send({
                type: 'broadcast',
                event: 'music_declined',
                payload: {
                  eventId,
                  songId: song.id,
                  receiverUserId: userRef.current?.id,
                  reason,
                },
              })
              .catch(() => {});
          };

          const executeAccept = async (opts?: { forcedSafePath?: boolean }) => {
            if (pendingInviteRef.current !== eventId) return;

            // Lease transfer on select: the selector is tick
            // authority for this event from accept onwards.
            dispatch({ type: 'SET_TICK_AUTHORITY', payload: sourceUserId });
            dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
            lastAuthorityTickAtRef.current = Date.now();

            // Accepting consumes the invite: the join card clears the
            // moment acceptance starts, whichever surface triggered it
            // (notification SYNC, ALWAYS ALLOW, or the Music tab card).
            dispatch({ type: 'SET_PENDING_INVITE', payload: null });

            // Immediately set current song so player hosts (YouTubePlayerHost, etc.) mount and register their bridge
            dispatch({ type: 'SET_CURRENT_SONG', payload: song });
            dispatch({ type: 'SET_SYNC_STATUS', payload: 'syncing' });
            dispatch({ type: 'SET_PLAYBACK_STATE', payload: 'loading' });

            // The receiving device must subscribe to native playback status too.
            // Without this callback, position may arrive via music_tick but duration stays 0:00.
            const onReceiverPlaybackStatus: audioService.StatusCallback = (status) => {
              if (!status.isLoaded) return;
              if (musicRef.current.currentSong?.id !== song.id) return;
              // Drop events belonging to another track (shared player /
              // callback slot — see MusicTab's selector callback).
              if (status.songId && status.songId !== song.id) return;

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
              // Close the feedback loop on the receiver too (MusicTab's
              // selector callback already does this): app playing state
              // follows the player's CONFIRMED state, so if the native
              // player diverges (missed command, ad behaviour), the app
              // learns it instead of insisting on a stale value.
              if (typeof status.playing === 'boolean' && status.playing !== musicRef.current.isPlaying) {
                dispatch({ type: 'SET_PLAYING', payload: status.playing });
              }
              if (status.didJustFinish) {
                dispatch({ type: 'SET_PLAYING', payload: false });
                // The track ended: the safe copy's job is done, and
                // whatever plays next routes normally.
                dispatch({ type: 'SET_PATH_OVERRIDE', payload: null });
              }
            };

            // ── Background-safe migration accept (PR #23) ────────
            // The sender backgrounded mid-song; this device resolves
            // ITS OWN safe copy of the same song (Connect is
            // per-device — the two cars may land on different safe
            // providers, and the tick thresholds already adapt per
            // provider on this side). Identity is preserved: the
            // candidate carries the pick's id, so the music_ready /
            // music_start_at guards below the handshake see the song
            // they expect.
            if (opts?.forcedSafePath) {
              const candidates = await resolveBackgroundSafeCandidates(song);
              let safeAccepted = false;
              for (const candidate of candidates) {
                if (pendingInviteRef.current !== eventId) return;
                const preparedSafe = await audioService.prepareTrack(
                  candidate.track,
                  onReceiverPlaybackStatus,
                  10000
                );
                if (!preparedSafe) continue;
                if (pendingInviteRef.current !== eventId) return;
                dispatch({ type: 'SET_CURRENT_SONG', payload: song });
                dispatch({ type: 'SET_PLAYBACK_STATE', payload: 'ready' });
                dispatch({
                  type: 'SET_PATH_OVERRIDE',
                  payload: { songId: song.id, path: candidate.path, label: candidate.label },
                });
                channel
                  .send({
                    type: 'broadcast',
                    event: 'music_ready',
                    payload: {
                      eventId,
                      eventSeq: typeof eventSeq === 'number' ? eventSeq : musicEventSeqRef.current,
                      songId: song.id,
                      receiverUserId: userRef.current?.id,
                      serverTimestamp: Date.now() + clockOffsetMsRef.current,
                      playbackPath: playbackPathKind(audioService.getActiveTrack()),
                      clockRttMs: lastClockRttMsRef.current,
                    },
                  })
                  .catch(() => {});
                armReceiverWatchdog(
                  {
                    eventId,
                    eventSeq: typeof eventSeq === 'number' ? eventSeq : musicEventSeqRef.current,
                    songId: song.id,
                    receiverUserId: userRef.current?.id,
                    serverTimestamp: Date.now() + clockOffsetMsRef.current,
                    playbackPath: playbackPathKind(audioService.getActiveTrack()),
                    clockRttMs: lastClockRttMsRef.current,
                  },
                  song.id,
                  song.title || 'the track'
                );
                safeAccepted = true;
                break;
              }
              if (safeAccepted) return;
              // No safe copy on THIS device (or every safe prepare
              // failed): fall through to the normal resolution below.
              // The device keeps its current path and stays in the
              // sync via ticks — a migration it never asked for must
              // not become its error.
            }

            // Audit F5: partner-supplied URLs are NEVER fetched. The
            // invite's audioUrl / song.audioUrl are attacker-controlled
            // strings that this phone would load in its media player
            // (IP beacon / parser exposure, auto-fetched under
            // Always-Allow). Resolve only from the track identity.
            void suppliedUrl;
            const unifiedTrack: audioService.UnifiedTrack = await resolveReceiverTrack(
              song,
              backendCrossMatchSearchers()
            );
            if (pendingInviteRef.current !== eventId) return;
            let resolvedAudioUrl = unifiedTrack.audioUrl ?? '';

            let loaded = false;

            // Non-audius providers (Spotify, YouTube) prepare directly via UnifiedMusicService
            if (unifiedTrack.source === 'spotify' || unifiedTrack.source === 'youtube') {
              // PR #40: explicit budget (was the 25s default, twice
              // with the retry = up to 50s of dead 'syncing' on a
              // weak link). YouTube keeps its cold-boot window via
              // the shared timeout source; Spotify gets 10s.
              const receiverPrepareBudget =
                unifiedTrack.source === 'youtube' || unifiedTrack.youtubeVideoId
                  ? ytPrepareBudgetMs(youtubeProvider.isColdStart())
                  : 10000;
              const prepareStartedAt = Date.now();
              loaded = await audioService.prepareTrack(
                unifiedTrack,
                onReceiverPlaybackStatus,
                receiverPrepareBudget
              );
              if (!loaded && pendingInviteRef.current === eventId) {
                // One silent retry before any error is surfaced. The
                // first attempt can lose transient races when the
                // provider has just switched (the previous provider is
                // still unloading, or the YouTube host has only just
                // mounted for the new song) — the observed symptom was
                // an error toast on the receiving device, after which
                // everything worked on the manual retry. Absorb that
                // first failure; only a second failure is a real error.
                await new Promise((r) => setTimeout(r, 400));
                // Only retry a FAST failure (transient race). A
                // failure that burned the whole budget is a weak
                // link — retrying doubles the dead time; the
                // watchdog/error surface owns it from here.
                if (
                  pendingInviteRef.current === eventId &&
                  Date.now() - prepareStartedAt < receiverPrepareBudget / 2
                ) {
                  loaded = await audioService.prepareTrack(
                    unifiedTrack,
                    onReceiverPlaybackStatus,
                    receiverPrepareBudget
                  );
                }
              }
              if (!loaded) {
                console.warn(`[music] ${unifiedTrack.source} track preparation failed for song:`, song.id);
                if (pendingInviteRef.current !== eventId) return;
                pendingInviteRef.current = null;
                sendMusicDeclined('prepare_failed');
                dispatch({ type: 'SET_PLAYBACK_STATE', payload: 'error' });
                dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
                const playbackError = audioService.getLastPlaybackError();
                notify({
                  id: `sync-err-${Date.now()}`,
                  type: 'music',
                  priority: 'high',
                  title:
                    playbackError?.title ||
                    `${unifiedTrack.source === 'youtube' ? 'YouTube' : 'Spotify'} Error`,
                  message:
                    playbackError?.message ||
                    (unifiedTrack.source === 'youtube'
                      ? `Could not cue YouTube video for "${song.title}". Please retry.`
                      : `Could not connect to Spotify player for "${song.title}". Please open Spotify and retry.`),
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
                return; // CRITICAL: Stop immediately. Never fall through to Audius generic audio resolution!
              }
            } else if (resolvedAudioUrl) {
              // STAGE 1: Prepare the supplied/direct stream URL for
              // Audius — same provider path and a 10s budget, matching
              // the selector (prepareAudio's unbounded 25s default was
              // half the receiver's stall).
              loaded = await audioService.prepareTrack(
                { ...unifiedTrack, audioUrl: resolvedAudioUrl },
                onReceiverPlaybackStatus,
                10000
              );
              if (!loaded) {
                console.warn('[music] Supplied stream URL failed or expired, requesting fresh URL with forceRefresh=true');
                resolvedAudioUrl = '';
              }
            }

            // STAGE 2: If stage 1 failed or empty, request 1 fresh URL from backend (STRICTLY AUDIUS ONLY)
            if (!loaded && unifiedTrack.source === 'audius') {
              if (pendingInviteRef.current !== eventId) return;
              try {
                const res = await authFetch(
                  `/api/music/play/${encodeURIComponent(song.id)}?forceRefresh=true`,
                  { timeoutMs: 8000 }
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
                sendMusicDeclined('prepare_failed');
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
              loaded = await audioService.prepareTrack(
                { ...unifiedTrack, audioUrl: resolvedAudioUrl },
                onReceiverPlaybackStatus,
                10000
              );
              if (!loaded) {
                console.warn('[music] Audio preparation failed on fresh URL retry for song:', song.id);
                if (pendingInviteRef.current !== eventId) return;
                pendingInviteRef.current = null;
                sendMusicDeclined('prepare_failed');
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
            const readyPayload = {
              eventId,
              eventSeq: typeof eventSeq === 'number' ? eventSeq : musicEventSeqRef.current,
              songId: song.id,
              receiverUserId: userRef.current?.id,
              serverTimestamp: Date.now() + clockOffsetMsRef.current,
              playbackPath: playbackPathKind(audioService.getActiveTrack()),
              clockRttMs: lastClockRttMsRef.current,
            };
            channel
              .send({ type: 'broadcast', event: 'music_ready', payload: readyPayload })
              .catch(() => {});
            armReceiverWatchdog(readyPayload, song.id, song.title || 'the track');
          };

          // Path migrations auto-accept — no prompt, no parked
          // invite. This is not a new song: the user already accepted
          // THIS song, and interrupting them to ask permission to
          // keep it playing while the partner's phone is in their
          // pocket would be wrong (the prompt would likely expire
          // unanswered and the migration would die with it). The
          // identity guard stays strict: the shortcut applies only
          // when the invite's song is the song this device is
          // currently playing; anything else falls through to the
          // normal invite handling below.
          if (isPathSwitch && musicRef.current.currentSong?.id === song.id) {
            await executeAccept({ forcedSafePath: true });
            return;
          }

          // If Always Allow enabled, auto-accept immediately and notify user.
          // This path never parks the invite: no pending state, no stored
          // accept closure (any stale one from an earlier invite is dropped).
          if (
            alwaysAllowForSender(
              alwaysAllowRef.current,
              mutedMusicSendersRef.current,
              sourceUserId
            )
          ) {
            pendingAcceptRef.current = null;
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

          // Manual-accept path: park the invite so it stays joinable
          // from the Music tab long after the notification below expires.
          pendingAcceptRef.current = executeAccept;
          dispatch({
            type: 'SET_PENDING_INVITE',
            payload: {
              eventId,
              songTitle: song.title || 'Unknown track',
              songArtist: song.artist || undefined,
              partnerName: userName || 'Partner',
            },
          });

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
                    pendingAcceptRef.current = null;
                    dispatch({ type: 'SET_PENDING_INVITE', payload: null });
                    sendMusicDeclined('dismissed');
                  }
                },
              },
            ],
          });
        }
      );

      // Step 2: Selector (lease holder) collects music_ready into
      // the group ready-set (Phase 3A). Start is hybrid: all
      // expected members answered (ready/declined) OR the 4s
      // timeout from the invite, min one ready, exactly once.
      // A ready after the start is a targeted catch-up for that
      // device only — never a group restart.
      const expectedReceiverIds = (): string[] => {
        if (participantsRef.current.some((r) => r.userId && r.userId !== userRef.current?.id)) {
          return presentReceiverIds(participantsRef.current, userRef.current?.id, Date.now());
        }
        return partnerRef.current?.id ? [partnerRef.current.id] : [];
      };

      const sendTargetedCatchUp = async (
        hs: MusicHandshake,
        targetUserId: string
      ) => {
        const currentSong = musicRef.current.currentSong;
        if (!currentSong || musicRef.current.activeEventId !== hs.eventId) return;
        const member = hs.ready.get(targetUserId);
        const nowServerMs = Date.now() + clockOffsetMsRef.current;
        // Group start still in the future: the late member simply
        // rides the same shared instant.
        if (
          hs.startAtServerMs !== null &&
          hs.startAtServerMs > nowServerMs + 100 &&
          hs.targetPositionMs !== null
        ) {
          channel
            .send({
              type: 'broadcast',
              event: 'music_start_at',
              payload: {
                eventId: hs.eventId,
                eventSeq: musicEventSeqRef.current,
                songId: currentSong.id,
                targetPositionMs: hs.targetPositionMs,
                startAtServerMs: hs.startAtServerMs,
                authorityUserId: userRef.current?.id,
                targetUserId,
                serverTimestamp: nowServerMs,
              },
            })
            .catch(() => {});
          return;
        }
        // Somebody answered after all: now it is shared.
        dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
        if (!musicRef.current.isPlaying) {
          // Paused group: align the late device paused; the next
          // resume broadcast starts everyone together.
          channel
            .send({
              type: 'broadcast',
              event: 'music_pause',
              payload: {
                positionMs: Math.max(0, Math.round(musicRef.current.positionMs)),
                songId: currentSong.id,
                authorityUserId: userRef.current?.id,
                requestingUserId: userRef.current?.id,
                eventId: hs.eventId,
                eventSeq: musicEventSeqRef.current,
                serverTimestamp: nowServerMs,
              },
            })
            .catch(() => {});
          return;
        }
        const margin = startMarginMs(
          playbackPathKind(audioService.getActiveTrack()),
          member?.playbackPath ?? null,
          Math.max(member?.clockRttMs ?? 0, lastClockRttMsRef.current ?? 0) || null,
          clockJitterMsRef.current
        );
        const currentPos = await audioService.getPosition();
        if (musicRef.current.activeEventId !== hs.eventId) return;
        const startAtServerMs = Date.now() + clockOffsetMsRef.current + margin;
        channel
          .send({
            type: 'broadcast',
            event: 'music_start_at',
            payload: {
              eventId: hs.eventId,
              eventSeq: musicEventSeqRef.current,
              songId: currentSong.id,
              // Position the group will be at on the shared instant.
              targetPositionMs: currentPos + margin,
              startAtServerMs,
              authorityUserId: userRef.current?.id,
              targetUserId,
              serverTimestamp: Date.now() + clockOffsetMsRef.current,
            },
          })
          .catch(() => {});
      };

      const startGroupFromHandshake = async (hs: MusicHandshake) => {
        const eventId = hs.eventId;
        const currentSong = musicRef.current.currentSong;
        if (!currentSong || musicRef.current.activeEventId !== eventId) return;
        const songId = currentSong.id;

        // The invite broadcasts while the selector prepares, so
        // ready can arrive before this device is ready. Wait for
        // local readiness (bounded); a failed prepare releases the
        // group via the selection flow's pause broadcast.
        {
          const waitDeadline = Date.now() + 10000;
          while (Date.now() < waitDeadline) {
            const active = audioService.getActiveTrack();
            if (
              active &&
              active.songId === songId &&
              (active.status === 'ready' ||
                active.status === 'playing' ||
                active.status === 'paused')
            ) {
              break;
            }
            if (musicRef.current.activeEventId !== eventId) return;
            await new Promise((r) => setTimeout(r, 25));
          }
          const active = audioService.getActiveTrack();
          if (!active || active.songId !== songId || active.status === 'error') {
            console.warn('[music_ready] local track not ready in time for songId:', songId);
            return;
          }
        }
        if (musicRef.current.activeEventId !== eventId) return;
        // Already playing this event (solo fallback
        // pre-start): late members catch up targeted, no restart.
        if (musicRef.current.isPlaying) {
          if (markStarted(hs, Date.now(), null, null)) {
            for (const userId of hs.ready.keys()) {
              void sendTargetedCatchUp(hs, userId);
            }
          }
          return;
        }

        await ensureFreshClock(sessionId);
        if (musicRef.current.activeEventId !== eventId) return;
        const migrationStash = migrationStartRef.current;
        const isMigrationStart =
          !!migrationStash && migrationStash.eventId === eventId;
        if (isMigrationStart) {
          migrationStartRef.current = null;
          if (migrationFallbackTimerRef.current) {
            clearTimeout(migrationFallbackTimerRef.current);
            migrationFallbackTimerRef.current = null;
          }
        }
        const targetPositionMs = isMigrationStart
          ? migrationStash.positionMs
          : await audioService.getPosition();
        // Margin covers the slowest starter in the ready set and
        // the worst measured clock RTT among them (Phase 3A).
        const { receiverPaths, maxClockRttMs } = readySetMarginInputs(hs);
        const startDelay = startMarginMs(
          playbackPathKind(audioService.getActiveTrack()),
          receiverPaths,
          Math.max(maxClockRttMs ?? 0, lastClockRttMsRef.current ?? 0) || null,
          clockJitterMsRef.current
        );
        const nowServerMs = Date.now() + clockOffsetMsRef.current;
        const startAtServerMs = nowServerMs + startDelay;

        // Start-once: only the first decision to reach here starts
        // the group; every later ready is a targeted catch-up.
        if (!markStarted(hs, Date.now(), startAtServerMs, targetPositionMs)) {
          return;
        }
        if (handshakeTimerRef.current) {
          clearTimeout(handshakeTimerRef.current);
          handshakeTimerRef.current = null;
        }
        const newSeq = nextMusicSeq(
          musicEventSeqRef.current,
          Date.now() + clockOffsetMsRef.current
        );
        musicEventSeqRef.current = newSeq;
        dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: newSeq });
        dispatch({ type: 'SET_TICK_AUTHORITY', payload: userRef.current?.id ?? null });
        lastAuthorityTickAtRef.current = Date.now();

        channel
          .send({
            type: 'broadcast',
            event: 'music_start_at',
            payload: {
              eventId,
              eventSeq: newSeq,
              songId,
              targetPositionMs,
              startAtServerMs,
              startAt: Date.now() + startDelay,
              authorityUserId: userRef.current?.id,
              serverTimestamp: nowServerMs,
            },
          })
          .catch(() => {});

        dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });

        const senderPath = playbackPathKind(audioService.getActiveTrack());
        const transportAtSchedule = lastTransportRef.current;
        const stopEpoch = audioService.getStopEpoch();
        setTimeout(async () => {
          if (musicRef.current.activeEventId !== eventId) return;
          // A pause from any car after this was scheduled wins.
          if (
            audioService.getStopEpoch() !== stopEpoch ||
            (lastTransportRef.current !== transportAtSchedule &&
              lastTransportRef.current.kind === 'pause')
          ) {
            return;
          }
          const started = await audioService.playPreparedAudio(
            songId,
            scheduledPlayPositionMs(
              targetPositionMs,
              startAtServerMs,
              Date.now() + clockOffsetMsRef.current,
              senderPath
            )
          );
          if (!started && audioService.getStopEpoch() !== stopEpoch) return;
          playbackStartedAtRef.current = Date.now();
          lastAuthorityTickAtRef.current = Date.now();
          if (started) {
            dispatch({ type: 'SET_PLAYING', payload: true });
          } else {
            dispatch({ type: 'SET_SYNC_STATUS', payload: 'error' });
            notify({
              id: `music-start-fail-${Date.now()}`,
              type: 'music',
              priority: 'high',
              title: 'Playback Failed',
              message: 'This device could not start the track. Try selecting it again.',
              duration: 5000,
            });
          }
        }, scheduledFireDelayMs(
          startAtServerMs,
          Date.now() + clockOffsetMsRef.current,
          senderPath
        ));

        // Snapshot persists the lease holder (the selector).
        persistAuthoritativeMusicState(sessionId, {
          eventId,
          eventSeq: newSeq,
          songId,
          songMetadata: currentSong,
          playbackAuthorityUserId: userRef.current?.id || '',
          requestingUserId: userRef.current?.id || '',
          positionMs: targetPositionMs,
          isPlaying: true,
          startAtServerMs,
        });
      };

      const applyHandshakeDecision = (
        hs: MusicHandshake,
        decision: ReturnType<typeof recordReady>
      ) => {
        if (decision.kind === 'start-group' || decision.kind === 'start-solo') {
          void startGroupFromHandshake(hs);
        } else if (decision.kind === 'catch-up') {
          void sendTargetedCatchUp(hs, decision.userId);
        } else if (decision.kind === 'wait' && !hs.started) {
          // Hybrid timeout from the invite instant.
          if (handshakeTimerRef.current) clearTimeout(handshakeTimerRef.current);
          const delay = Math.max(
            0,
            hs.invitedAtMs + GROUP_START_TIMEOUT_MS - Date.now()
          );
          handshakeTimerRef.current = setTimeout(() => {
            handshakeTimerRef.current = null;
            applyHandshakeDecision(
              hs,
              handshakeTimeoutDecision(hs, Date.now())
            );
          }, delay);
        }
      };

      channel.on(
        'broadcast',
        { event: 'music_ready' },
        async ({ payload }: { payload: any }) => {
          if (!payload) return;
          const { eventId, songId, eventSeq, receiverUserId, playbackPath, clockRttMs } = payload;
          if (!isFromPartner(receiverUserId)) return;
          const currentSong = musicRef.current.currentSong;

          if (typeof eventSeq === 'number' && eventSeq < musicEventSeqRef.current) {
            logMusicSync('music_ready rejected stale sequence', {
              incoming: eventSeq,
              current: musicEventSeqRef.current,
            });
            return;
          }
          if (
            !currentSong ||
            !songId ||
            currentSong.id !== songId ||
            !eventId ||
            musicRef.current.activeEventId !== eventId
          ) {
            return;
          }
          // Only the selector/lease holder runs the handshake;
          // other members also hear every ready broadcast.
          const hs =
            outgoingHandshake(eventId) ??
            (musicRef.current.tickAuthorityUserId === userRef.current?.id
              ? registerOutgoingInvite(eventId, songId, Date.now(), userRef.current?.id, eventSeq)
              : null);
          if (!hs) return;
          if (musicRef.current.tickAuthorityUserId !== userRef.current?.id) return;

          // Selector already playing (solo fallback beat the ready,
          // pre-started): this ready is late.
          if (musicRef.current.isPlaying && !hs.started) {
            markStarted(hs, Date.now(), null, null);
          }
          const decision = recordReady(
            hs,
            {
              userId: receiverUserId,
              playbackPath:
                playbackPath === 'native' ||
                playbackPath === 'connect' ||
                playbackPath === 'youtube'
                  ? playbackPath
                  : null,
              clockRttMs: typeof clockRttMs === 'number' ? clockRttMs : null,
              readyAtMs: Date.now(),
            },
            expectedReceiverIds(),
            Date.now()
          );
          applyHandshakeDecision(hs, decision);
        }
      );

      // A member declined / could not prepare: stop waiting for them.
      channel.on(
        'broadcast',
        { event: 'music_declined' },
        ({ payload }: { payload: any }) => {
          if (!payload) return;
          const { eventId, receiverUserId } = payload;
          if (!isFromPartner(receiverUserId)) return;
          const hs = outgoingHandshake(eventId);
          if (!hs || musicRef.current.activeEventId !== eventId) return;
          if (musicRef.current.tickAuthorityUserId !== userRef.current?.id) return;
          applyHandshakeDecision(
            hs,
            recordDeclined(hs, receiverUserId, expectedReceiverIds(), Date.now())
          );
        }
      );

      // ── Lease claim (election / handover successor) ───────────
      channel.on(
        'broadcast',
        { event: 'music_lease_claim' },
        ({ payload }: { payload: any }) => {
          if (!payload) return;
          const { eventId, songId, authorityUserId, previousAuthorityUserId } = payload;
          if (!isFromParticipant(authorityUserId)) return;
          const currentSong = musicRef.current.currentSong;
          if (!currentSong || currentSong.id !== songId) return;
          if (
            musicRef.current.activeEventId !== eventId &&
            pendingInviteRef.current !== eventId
          ) {
            return;
          }
          const silenceMs =
            Date.now() -
            (lastAuthorityTickAtRef.current || playbackStartedAtRef.current || Date.now());
          if (
            !leaseClaimAcceptable({
              claimantUserId: authorityUserId,
              previousAuthorityUserId,
              currentAuthorityUserId: musicRef.current.tickAuthorityUserId,
              selfUserId: userRef.current?.id ?? null,
              rosterUserIds: participantsRef.current.map((r) => r.userId),
              silenceMs,
              viaHandover: payload.viaHandover === true,
            })
          ) {
            return;
          }
          // New lease holder. If that was me, my tick effect stops
          // (authority no longer me) — single writer restored.
          dispatch({ type: 'SET_TICK_AUTHORITY', payload: authorityUserId });
          dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
          lastAuthorityTickAtRef.current = Date.now();
          lastReceivedTickSeqRef.current = 0;
          logMusicSync('music_lease_claim_accepted', { eventId });
        }
      );

      // ── Authority handover (backgrounding authority, no safe
      // copy): the named successor claims the lease; everyone else
      // pre-installs them so ticks land the moment they start.
      channel.on(
        'broadcast',
        { event: 'music_authority_handover' },
        async ({ payload }: { payload: any }) => {
          if (!payload) return;
          const { eventId, songId, fromUserId, toUserId } = payload;
          if (!isFromParticipant(fromUserId)) return;
          if (musicRef.current.tickAuthorityUserId !== fromUserId) return;
          const currentSong = musicRef.current.currentSong;
          if (!currentSong || currentSong.id !== songId) return;
          if (musicRef.current.activeEventId !== eventId) return;
          if (toUserId === userRef.current?.id) {
            dispatch({ type: 'SET_TICK_AUTHORITY', payload: toUserId });
            lastAuthorityTickAtRef.current = Date.now();
            lastReceivedTickSeqRef.current = 0;
            localTickSequenceRef.current = 0;
            channel
              .send({
                type: 'broadcast',
                event: 'music_lease_claim',
                payload: {
                  eventId,
                  songId,
                  authorityUserId: toUserId,
                  previousAuthorityUserId: fromUserId,
                  viaHandover: true,
                  serverTimestamp: Date.now() + clockOffsetMsRef.current,
                },
              })
              .catch(() => {});
            persistAuthoritativeMusicState(sessionId, {
              eventId,
              eventSeq: musicEventSeqRef.current,
              songId,
              songMetadata: currentSong,
              playbackAuthorityUserId: toUserId,
              requestingUserId: toUserId,
              positionMs: await audioService.getPosition().catch(() => musicRef.current.positionMs),
              isPlaying: musicRef.current.isPlaying,
            });
          } else if (isFromParticipant(toUserId)) {
            dispatch({ type: 'SET_TICK_AUTHORITY', payload: toUserId });
            lastAuthorityTickAtRef.current = Date.now();
            lastReceivedTickSeqRef.current = 0;
          }
        }
      );

      // Step 3: Receiver receives music_start_at from Sender
      channel.on(
        'broadcast',
        { event: 'music_start_at' },
        ({ payload }: { payload: any }) => {
          if (!payload) return;
          const {
            eventId,
            eventSeq,
            songId,
            startAtServerMs,
            startAt,
            targetPositionMs,
            authorityUserId,
            targetUserId,
          } = payload;

          if (!eventId || !songId || !authorityUserId) {
            return;
          }
          if (!isFromPartner(authorityUserId)) return;
          // Targeted catch-up (Phase 3A): only the named device
          // acts; the rest of the group is undisturbed. Old builds
          // never send targetUserId and never receive one in a
          // group (old-app gate), so 2-driver behaviour is intact.
          if (targetUserId && targetUserId !== userRef.current?.id) return;
          // Already playing this event: a catch-up resend must not
          // restart us; ticks own drift from here.
          if (
            targetUserId &&
            musicRef.current.isPlaying &&
            musicRef.current.activeEventId === eventId &&
            musicRef.current.currentSong?.id === songId
          ) {
            return;
          }

          if (typeof eventSeq === 'number') {
            if (eventSeq < musicEventSeqRef.current) {
              logMusicSync('music_start_at rejected stale sequence', {
                incoming: eventSeq,
                current: musicEventSeqRef.current,
              });
              return;
            }
            musicEventSeqRef.current = eventSeq;
            dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: eventSeq });
          }

          if (pendingInviteRef.current && pendingInviteRef.current !== eventId) {
            return;
          }
          if (musicRef.current.currentSong?.id !== songId) {
            return;
          }
          // The scheduled start landed — the watchdog's job is done.
          clearReceiverWatchdog(eventId);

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

          const receiverOwnPath = playbackPathKind(activeTrack);
          let delay = 0;
          if (typeof startAtServerMs === 'number') {
            const currentServerMs = Date.now() + clockOffsetMsRef.current;
            delay = scheduledFireDelayMs(startAtServerMs, currentServerMs, receiverOwnPath);
          } else if (typeof startAt === 'number') {
            delay = Math.max(0, startAt - startLeadMs(receiverOwnPath) - Date.now());
          }

          const startSeq = typeof eventSeq === 'number' ? eventSeq : musicEventSeqRef.current;
          lastTransportRef.current = {
            seq: startSeq,
            serverTs: typeof startAtServerMs === 'number' ? startAtServerMs : lastTransportRef.current.serverTs,
            kind: 'start',
          };

          // Joining mid-song: go to the place now, while silent, so only
          // play() is left for the shared instant.
          if (
            receiverOwnPath === 'native' &&
            delay > 100 &&
            targetPositionMs > 0 &&
            !musicRef.current.isPlaying
          ) {
            void audioService.seekAudio(targetPositionMs);
          }

          scheduledStartTimerRef.current = setTimeout(async () => {
            scheduledStartTimerRef.current = null;

            if (pendingInviteRef.current && pendingInviteRef.current !== eventId) {
              return;
            }
            if (musicRef.current.currentSong?.id !== songId) {
              return;
            }
            // A pause that landed after this start was scheduled wins —
            // the pause handler also clears this timer, this is the
            // belt-and-braces check for a pause in the same tick.
            const nowT = lastTransportRef.current;
            if (nowT.kind === 'pause' && nowT.seq >= startSeq) {
              return;
            }

            // Verify native track identity still matches at the moment timer fires
            const trackAtStart = audioService.getActiveTrack();
            if (!trackAtStart || trackAtStart.songId !== songId || trackAtStart.status === 'error') {
              console.warn('[music_start_at] Rejected timer start: native track mismatch at trigger time');
              return;
            }

            // Firing early by our start lead: command the target
            // position itself; advance only if genuinely late.
            let playPositionMs = targetPositionMs;
            if (typeof startAtServerMs === 'number') {
              playPositionMs = scheduledPlayPositionMs(
                targetPositionMs,
                startAtServerMs,
                Date.now() + clockOffsetMsRef.current,
                receiverOwnPath
              );
            }

            const started = await audioService.playPreparedAudio(
              songId,
              playPositionMs
            );
            if (started) {
              playbackStartedAtRef.current = Date.now();
              // New playback instance: accept the authority's ticks from
              // sequence 0 (previously a stale high watermark could make
              // us drop a new authority's ticks for minutes).
              lastReceivedTickSeqRef.current = 0;
              lastAuthorityTickAtRef.current = Date.now();
              dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
              dispatch({ type: 'SET_TICK_AUTHORITY', payload: authorityUserId });
              dispatch({ type: 'SET_PLAYING', payload: true });
              dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
              pendingInviteRef.current = null;
              // Playback started: the invite is fully consumed, so the
              // late-join surface clears too.
              pendingAcceptRef.current = null;
              dispatch({ type: 'SET_PENDING_INVITE', payload: null });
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
          revision?: number;
          eventSeq?: number;
          tickSequence?: number;
          serverTimestamp?: number;
          intervalMs?: number;
        };

        const activeEventId = musicRef.current.activeEventId;
        const tickAuthority = musicRef.current.tickAuthorityUserId;
        const currentSong = musicRef.current.currentSong;

        // The phone this one took over from missed the claim: repeat it.
        const lease = heldLeaseRef.current;
        if (
          lease &&
          tickAuthority === userRef.current?.id &&
          currentSong &&
          shouldRepeatLeaseClaim({
            lease,
            tickEventId: p.eventId,
            tickAuthorityUserId: p.authorityUserId,
            nowMs: Date.now(),
          })
        ) {
          lease.lastSentAtMs = Date.now();
          channel
            .send({
              type: 'broadcast',
              event: 'music_lease_claim',
              payload: {
                eventId: lease.eventId,
                songId: currentSong.id,
                authorityUserId: tickAuthority,
                previousAuthorityUserId: lease.previousAuthorityUserId,
                serverTimestamp: Date.now() + clockOffsetMsRef.current,
              },
            })
            .catch(() => {});
          return;
        }

        const incomingRev = p.revision ?? p.eventSeq;
        if (typeof incomingRev === 'number') {
          if (incomingRev < musicRevisionRef.current) {
            // Reject tick from stale revision
            return;
          }
          if (incomingRev === musicRevisionRef.current && typeof p.tickSequence === 'number') {
            if (p.tickSequence <= lastReceivedTickSeqRef.current) {
              // Out-of-order tick within the same revision: reject!
              return;
            }
            lastReceivedTickSeqRef.current = p.tickSequence;
          }
        }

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
          !isFromPartner(p.authorityUserId) ||
          p.authorityUserId === userRef.current?.id ||
          typeof p.positionMs !== 'number' ||
          !isFinite(p.positionMs) ||
          p.positionMs < 0 ||
          !musicRef.current.isPlaying
        ) {
          return;
        }

        // Valid authority tick: lease is alive (election input).
        lastAuthorityTickAtRef.current = Date.now();
        authorityCadenceRef.current = { userId: p.authorityUserId, everyMs: p.intervalMs };

        // 2. Strict native player check: active track must exist and match p.songId
        const activeTrack = audioService.getActiveTrack();
        if (!activeTrack || activeTrack.songId !== p.songId) {
          return;
        }

        const currentLocalPos = await audioService.getPosition();
        // Target computed AFTER the local read, for the same "now"
        // the local position describes. Before, target was computed
        // first and the awaited read (bridge/API latency) made the
        // comparison — and any seek — stale by that latency.
        let elapsedSinceServerTick = 150;
        if (typeof p.serverTimestamp === 'number') {
          const currentServerMs = Date.now() + clockOffsetMsRef.current;
          elapsedSinceServerTick = Math.max(0, Math.min(2500, currentServerMs - p.serverTimestamp));
        }
        const target = p.positionMs + elapsedSinceServerTick;
        const drift = Math.abs(target - currentLocalPos);

        // Provider-aware correction threshold. The old single 1200ms
        // dead-zone meant a stable, clearly audible ~1s offset was NEVER
        // corrected for a whole song. The bands were tightened again
        // (400/600/250, with a 1s tick and a 2s correction cooldown)
        // after the remaining steady-state offset stayed recognisable
        // on device: native players (Audius, and Spotify tracks
        // delegated to the native player) seek in tens of ms, so they
        // correct at 250ms. Spotify Connect seeks slowly over its API,
        // so it keeps the widest band at 600ms. YouTube sits between:
        // its iframe seeks are fast, and since the provider started
        // projecting positions forward between bridge reads, both
        // sides of this comparison are fresh — a 400ms band corrects
        // real offsets without chasing read noise.
        // PR #42 per-source drift policy (research item 4): native
        // players rate-nudge small drift inaudibly and seek only
        // large drift; YouTube/Spotify keep device-verified dead
        // bands (400/600ms) widening toward 1.5s as measured jitter
        // grows, so a jittery link is not chased with audible seeks.
        const signedDrift = target - currentLocalPos;
        const driftSource = activeTrack.audioUrl ? 'audius' : activeTrack.source;
        const settling =
          playbackStartedAtRef.current > 0 &&
          Date.now() - playbackStartedAtRef.current < SETTLING_WINDOW_MS;
        const action = driftCorrection({
          // Spotify tracks delegated to the native player (audioUrl
          // present) rate-nudge like Audius; Connect cannot.
          source: driftSource,
          signedDriftMs: signedDrift,
          jitterMs: clockJitterMsRef.current,
          settling,
          nudging: rateNudgedRef.current,
        });
        const nowMs = Date.now();
        // Corrections may repeat faster while settling (start
        // residue), then back off so steady playback is not chased.
        const correctionCooldownMs = settling ? 1000 : 2000;
        // Aim the seek ahead by its own latency so it LANDS on the
        // authority position instead of behind it (see seekLeadMs).
        const seekTarget = target + seekLeadMs(driftSource);
        if (action.kind === 'nudge') {
          if (audioService.setRate(action.rate)) {
            rateNudgedRef.current = true;
          } else if (drift > 250 && nowMs - lastTickCorrectionAtRef.current > correctionCooldownMs) {
            // Provider claimed native but cannot rate-nudge: fall
            // back to the pre-#42 native seek band.
            lastTickCorrectionAtRef.current = nowMs;
            await audioService.seekAudio(seekTarget);
            dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: target } });
          }
        } else {
          if (rateNudgedRef.current) {
            audioService.setRate(1);
            rateNudgedRef.current = false;
          }
          if (action.kind === 'seek' && nowMs - lastTickCorrectionAtRef.current > correctionCooldownMs) {
            lastTickCorrectionAtRef.current = nowMs;
            await audioService.seekAudio(seekTarget);
            dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: target } });
          }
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
          eventSeq?: number;
          serverTimestamp?: number;
        };

        if (!p.songId || !p.requestingUserId) return;
        if (!isFromParticipant(p.requestingUserId)) {
          return;
        }

        if (typeof p.eventSeq === 'number') {
          if (p.eventSeq < musicEventSeqRef.current) return;
          musicEventSeqRef.current = p.eventSeq;
          dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: p.eventSeq });
        }

        // Transport watermark: a pause cancels any pending scheduled
        // resume/start on this device, and records itself as the newest
        // transport event so a stale resume timer can't resurrect
        // playback afterwards.
        if (scheduledResumeTimerRef.current) {
          clearTimeout(scheduledResumeTimerRef.current);
          scheduledResumeTimerRef.current = null;
        }
        if (scheduledStartTimerRef.current) {
          clearTimeout(scheduledStartTimerRef.current);
          scheduledStartTimerRef.current = null;
        }
        lastTransportRef.current = {
          seq: typeof p.eventSeq === 'number' ? p.eventSeq : lastTransportRef.current.seq,
          serverTs: typeof p.serverTimestamp === 'number' ? p.serverTimestamp : lastTransportRef.current.serverTs,
          kind: 'pause',
        };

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
          // Align the NATIVE paused position too — previously only state
          // was updated, so the two devices resumed from different actual
          // positions while the UI showed one shared position.
          void (async () => {
            try {
              const localPos = await audioService.getPosition();
              if (Math.abs(localPos - validPos) > Math.min(300, alignToleranceMs(playbackPathKind(activeTrack)))) {
                await audioService.seekAudio(validPos);
              }
            } catch {
              // best-effort alignment; state position is already set
            }
          })();
        }

        // Persist the pause regardless of who holds tick authority: a
        // non-authority pause used to never reach the snapshot, so a
        // later reconnect/reconcile resurrected the song as "playing"
        // and resumed it on both devices.
        persistAuthoritativeMusicState(sessionId, {
          eventId: p.eventId || musicRef.current.activeEventId || 'pause',
          eventSeq: musicEventSeqRef.current,
          songId: p.songId,
          songMetadata: currentSong,
          playbackAuthorityUserId: musicRef.current.tickAuthorityUserId || userRef.current?.id || p.requestingUserId,
          requestingUserId: p.requestingUserId,
          positionMs: validPos ?? musicRef.current.positionMs,
          isPlaying: false,
        });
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
          eventSeq?: number;
          serverTimestamp?: number;
          startAtServerMs?: number;
        };

        if (!p.songId || !p.requestingUserId) return;
        if (!isFromParticipant(p.requestingUserId)) {
          return;
        }

        if (typeof p.eventSeq === 'number') {
          if (p.eventSeq < musicEventSeqRef.current) return;
          musicEventSeqRef.current = p.eventSeq;
          dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: p.eventSeq });
        }

        // Transport watermark: reject a resume that is not strictly
        // newer than the last transport event applied here. On a full
        // tie (same seq, same server timestamp) a pause beats a resume,
        // so two devices acting in the same instant converge instead of
        // ending in opposite states.
        const resumeSeq = typeof p.eventSeq === 'number' ? p.eventSeq : lastTransportRef.current.seq;
        const resumeTs = typeof p.serverTimestamp === 'number' ? p.serverTimestamp : 0;
        const lastT = lastTransportRef.current;
        if (
          resumeSeq < lastT.seq ||
          (resumeSeq === lastT.seq && resumeTs < lastT.serverTs) ||
          (resumeSeq === lastT.seq && resumeTs === lastT.serverTs && lastT.kind === 'pause')
        ) {
          return;
        }
        lastTransportRef.current = { seq: resumeSeq, serverTs: resumeTs, kind: 'resume' };
        const resumeWatermark = { seq: resumeSeq, serverTs: resumeTs };

        const currentSong = musicRef.current.currentSong;
        if (!currentSong || p.songId !== currentSong.id) {
          return;
        }

        const activeTrack = audioService.getActiveTrack();
        const authorityToSet = p.authorityUserId || musicRef.current.tickAuthorityUserId || p.requestingUserId;
        if (activeTrack && activeTrack.songId === p.songId && activeTrack.status !== 'error') {
          if (typeof p.positionMs === 'number' && isFinite(p.positionMs) && p.positionMs >= 0) {
            const currentPos = await audioService.getPosition();
            if (Math.abs(currentPos - p.positionMs) > alignToleranceMs(playbackPathKind(activeTrack))) {
              await audioService.seekAudio(p.positionMs);
            }
            dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: p.positionMs } });
          }
          // Scheduled resume: the sender now names a shared future instant
          // (startAtServerMs) instead of resuming immediately and letting
          // this device resume whenever the broadcast happened to land —
          // that gap WAS the resume skew. Legacy payloads without it fall
          // back to immediate resume.
          const doResume = async () => {
            if (musicRef.current.currentSong?.id !== p.songId) return;
            // Fire-time revalidation: a pause that landed after this
            // resume was scheduled must win — the anonymous timer used
            // to resurrect playback ~600ms after the partner paused.
            const nowT = lastTransportRef.current;
            if (
              nowT.kind === 'pause' &&
              (nowT.seq > resumeWatermark.seq ||
                (nowT.seq === resumeWatermark.seq && nowT.serverTs >= resumeWatermark.serverTs))
            ) {
              return;
            }
            const stopEpoch = audioService.getStopEpoch();
            await audioService.resumeAudio();
            if (audioService.getStopEpoch() !== stopEpoch) return; // paused meanwhile
            playbackStartedAtRef.current = Date.now();
            dispatch({ type: 'SET_PLAYING', payload: true });
            dispatch({ type: 'SET_TICK_AUTHORITY', payload: authorityToSet });
            if (p.eventId) {
              dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: p.eventId });
            }
            dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
          };
          if (typeof p.startAtServerMs === 'number') {
            // Pre-fire by this player's start lead, same as start.
            const resumeDelay = scheduledFireDelayMs(
              p.startAtServerMs,
              Date.now() + clockOffsetMsRef.current,
              playbackPathKind(activeTrack)
            );
            if (resumeDelay > 30) {
              if (scheduledResumeTimerRef.current) {
                clearTimeout(scheduledResumeTimerRef.current);
              }
              scheduledResumeTimerRef.current = setTimeout(() => {
                scheduledResumeTimerRef.current = null;
                void doResume();
              }, resumeDelay);
            } else {
              await doResume();
            }
          } else {
            await doResume();
          }
        } else if (currentSong.audioUrl) {
          await audioService.prepareAudio(currentSong.id, currentSong.audioUrl);
          const newest = lastTransportRef.current;
          if (newest.kind === 'pause' && newest.seq >= resumeWatermark.seq) return;
          if (!(await audioService.playPreparedAudio(currentSong.id, p.positionMs ?? 0))) return;
          dispatch({ type: 'SET_PLAYING', payload: true });
          dispatch({ type: 'SET_TICK_AUTHORITY', payload: authorityToSet });
          if (p.eventId) {
            dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: p.eventId });
          }
          dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
        }

        if (authorityToSet === userRef.current?.id) {
          persistAuthoritativeMusicState(sessionId, {
            eventId: p.eventId || musicRef.current.activeEventId || 'resume',
            eventSeq: musicEventSeqRef.current,
            songId: p.songId,
            songMetadata: currentSong,
            playbackAuthorityUserId: authorityToSet,
            requestingUserId: p.requestingUserId,
            positionMs: p.positionMs ?? musicRef.current.positionMs,
            isPlaying: true,
          });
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
          eventSeq?: number;
          serverTimestamp?: number;
        };

        if (!p.songId || !p.requestingUserId) return;
        if (!isFromParticipant(p.requestingUserId)) {
          return;
        }

        if (typeof p.eventSeq === 'number') {
          if (p.eventSeq < musicEventSeqRef.current) return;
          musicEventSeqRef.current = p.eventSeq;
          dispatch({ type: 'SET_MUSIC_EVENT_SEQ', payload: p.eventSeq });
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
          // Transit compensation: while playing, the song has advanced
          // since the sender seeked. The payload's serverTimestamp tells us
          // by how much — previously it was ignored and the receiver
          // seeked to a stale position, instantly drifting by the network
          // latency on every seek.
          let targetPos = p.positionMs;
          if (musicRef.current.isPlaying && typeof p.serverTimestamp === 'number') {
            const transit = Math.max(
              0,
              Math.min(1000, Date.now() + clockOffsetMsRef.current - p.serverTimestamp)
            );
            targetPos = p.positionMs + transit;
          }
          // Aim ahead by the seek's own latency, as drift correction does.
          const lead = musicRef.current.isPlaying
            ? seekLeadMs(nativeTrack.audioUrl ? 'audius' : nativeTrack.source)
            : 0;
          await audioService.seekAudio(targetPos + lead);
          dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: targetPos } });
          if (p.authorityUserId) {
            dispatch({ type: 'SET_TICK_AUTHORITY', payload: p.authorityUserId });
          }

          if (musicRef.current.tickAuthorityUserId === userRef.current?.id) {
            persistAuthoritativeMusicState(sessionId, {
              eventId: p.eventId || musicRef.current.activeEventId || 'seek',
              eventSeq: musicEventSeqRef.current,
              songId: p.songId,
              songMetadata: currentSong,
              playbackAuthorityUserId: musicRef.current.tickAuthorityUserId,
              requestingUserId: p.requestingUserId,
              positionMs: p.positionMs,
              isPlaying: musicRef.current.isPlaying,
            });
          }
        } catch (err) {
          console.warn('[music_seek] seekAudio error:', err);
        }
      });

      // ── Route Proposals (Privacy-Enforced: No Coordinates Broadcast) ──
      channel.on('broadcast', { event: 'route_proposal' }, ({ payload }: { payload: any }) => {
        if (!payload || isDuplicate(payload.proposalId || payload.eventId)) return;
        const {
          proposalId,
          proposerUserId,
          proposerName,
          destination,
          destinationName,
          routeId,
          routeTitle,
          alternativeRouteSummary,
          routeSummary,
          distanceMeters,
          durationSeconds,
          deltaDistanceMeters,
          deltaDurationSeconds,
          corridorRoads,
        } = payload;

        if (!isFromPartner(proposerUserId)) return;

        // Strict location privacy check: reject payload if raw coordinates were sent
        if (payload.coordinates || payload.geometry || payload.coords || payload.polyline) {
          console.warn('[route_proposal] Rejected broadcast violating location privacy policy.');
          return;
        }

        const propId = proposalId || newEventId('prop');
        const proposal: RouteProposalItem = {
          id: propId,
          proposalId: propId,
          proposerId: proposerUserId || '',
          proposerUserId,
          proposerName: rosterNameFor(proposerUserId, proposerName || 'Partner'),
          destinationName: destinationName || destination?.name || myDestinationRef.current?.name || 'Destination',
          routeId: routeId || payload.routeId,
          routeTitle: routeTitle || payload.routeTitle || alternativeRouteSummary || 'Alternative Route',
          alternativeRouteSummary: alternativeRouteSummary || routeTitle || 'Alternative Route',
          // Corridor identity (major road names only, sanitised):
          // what "Keep New Route" matches against local alternatives.
          corridorRoads: Array.isArray(corridorRoads)
            ? corridorRoads
                .filter((r: unknown) => typeof r === 'string' && r.trim().length > 0)
                .map((r: string) => r.trim().slice(0, 100))
                .slice(0, 6)
            : undefined,
          routeSummary: routeSummary || {
            summary: alternativeRouteSummary || routeTitle || 'Alternative Route',
            distanceMeters: distanceMeters ?? (payload.distanceMeters || 0),
            durationSeconds: durationSeconds ?? (payload.durationSeconds || 0),
            deltaDistanceMeters,
            deltaDurationSeconds,
          },
          deltaDistanceMeters,
          deltaDurationSeconds,
          destinationVersion: serverVersionOf(payload.destinationVersion) ?? undefined,
          createdAt: Date.now(),
          expiresAtMs: proposalDeadline(payload.expiresInMs, Date.now()),
        };
        // Too late, or made for a destination already replaced here.
        if (isProposalExpired(proposal, Date.now())) return;
        const shown = myDestinationRef.current;
        const knownVersion = destinationSyncRef.current.destinationServerVersion;
        if (
          proposal.destinationVersion &&
          knownVersion !== null &&
          proposal.destinationVersion < knownVersion &&
          isProposalObsolete(
            proposal,
            shown ? { name: shown.name, serverVersion: knownVersion } : null
          )
        ) {
          return;
        }

        dispatch({ type: 'SET_ROUTE_PROPOSAL', payload: proposal });

        notify({
          id: propId,
          type: 'route',
          priority: 'high',
          title: 'Route Suggestion',
          message: `${proposal.proposerName} suggested a new route: ${proposal.alternativeRouteSummary}. Switching changes only your route.`,
          duration: 12000,
        });
        interruptionEvent(
          'route_changed',
          `suggested ${proposal.alternativeRouteSummary}`,
          propId,
          { actorId: proposerUserId, actorName: proposal.proposerName }
        );
      });

      channel.on('broadcast', { event: 'route_decision' }, ({ payload }: { payload: any }) => {
        if (!payload) return;
        const { proposalId, decisionUserId, decision } = payload;

        // A vote is sender-bound: the voter must be a roster
        // member other than me. The proposer can never vote on
        // their own suggestion — on a receiver's phone the
        // proposer IS a roster member, so a forged vote naming
        // the proposer must fail here as well as in the tally
        // (eligible voters exclude the proposer by construction).
        if (!isFromPartner(decisionUserId)) return;
        if (isDuplicate(payload.eventId)) return;
        if (decision !== 'accepted' && decision !== 'rejected') return;
        if (typeof proposalId !== 'string' || !proposalId) return;

        // Local-decide + tally: only the proposer's device
        // tallies. A vote NEVER reroutes or reverts anyone —
        // each driver already decided for their own car, and
        // the proposer keeps the route they chose regardless of
        // how the tally lands. Other receivers ignore votes.
        const outgoing = outgoingRouteProposalRef.current;
        if (!outgoing || outgoing.proposalId !== proposalId) return;
        if (!outgoing.eligibleVoterIds.includes(decisionUserId)) return;
        if (outgoing.votes[decisionUserId]) return; // first vote wins
        // Timers pause in the background: check the clock as well.
        if (isProposalExpired(outgoing, Date.now())) return;

        dispatch({
          type: 'APPLY_ROUTE_PROPOSAL_VOTE',
          payload: { proposalId, voterId: decisionUserId, decision },
        });

        const voterName = rosterNameFor(
          decisionUserId,
          payload.decisionUserName || 'Driver'
        );
        const acceptedCount =
          Object.values(outgoing.votes).filter((v) => v === 'accepted')
            .length + (decision === 'accepted' ? 1 : 0);
        notify({
          id: `route-vote-${proposalId}-${decisionUserId}`,
          type: 'route',
          priority: 'normal',
          title: 'Route Suggestion',
          message:
            decision === 'accepted'
              ? `${voterName} switched their route · ${acceptedCount} of ${outgoing.eligibleVoterIds.length} accepted`
              : `${voterName} kept their route · ${acceptedCount} of ${outgoing.eligibleVoterIds.length} accepted`,
          duration: 4000,
        });
        interruptionEvent(
          'route_changed',
          decision === 'accepted'
            ? `switched their route · ${acceptedCount} of ${outgoing.eligibleVoterIds.length} accepted`
            : `kept their route · ${acceptedCount} of ${outgoing.eligibleVoterIds.length} accepted`,
          `route-vote:${proposalId}:${decisionUserId}`,
          { actorId: decisionUserId, actorName: voterName }
        );
      });

      // ── Navigation start/stop sync ────────────────────────────
      // When the partner starts navigating, offer to start here too
      // (ActiveDriveScreen renders the prompt from state.navInvite).
      channel.on('broadcast', { event: 'navigation_started' }, ({ payload }: { payload: any }) => {
        if (!payload || isDuplicate(payload.eventId)) return;
        if (!isFromPartner(payload.sourceUserId)) return;
        const fromName = rosterNameFor(payload.sourceUserId, payload.userName || 'Partner');
        dispatch({
          type: 'SET_NAV_INVITE',
          payload: { fromName, fromUserId: payload.sourceUserId, at: Date.now() },
        });
        notify({
          id: payload.eventId || `nav-start-${Date.now()}`,
          type: 'route',
          priority: 'high',
          title: 'Navigation Started',
          message: `${fromName} started navigation. Tap the prompt to start yours too.`,
          duration: 10000,
        });
        interruptionEvent(
          'route_changed',
          'started navigation',
          payload.eventId || `nav-start:${Date.now()}`,
          { actorId: payload.sourceUserId, actorName: fromName }
        );
      });

      channel.on('broadcast', { event: 'navigation_stopped' }, ({ payload }: { payload: any }) => {
        if (!payload || isDuplicate(payload.eventId)) return;
        if (!isFromPartner(payload.sourceUserId)) return;
        // Withdraw that driver's own invite; never force-stop this
        // device's navigation. Silent: navigation_ended, sent with
        // it, is the one that tells the user.
        dispatch({ type: 'WITHDRAW_NAV_INVITE', payload: payload.sourceUserId });
      });

      // ── Partner joined (fast path) ──────────────────────────────
      // The joiner broadcasts this the moment its join succeeds. The
      // creator's wake-up otherwise depends on a postgres_changes
      // UPDATE on public.sessions — which never fires on databases
      // built before sessions joined the realtime publication — or on
      // the 20s heartbeat. Running reconcile immediately starts
      // location tracking (via the reactive lifecycle) and seeds the
      // partner state in ~a second instead. Idempotent: reconcile is
      // the same convergence the subscribe callback already runs.
      // Join/leave wake-ups converge through reconcile (server
      // truth), debounced so a join storm or a spamming member
      // cannot turn broadcasts into a reconcile flood.
      let lastMembershipReconcileAt = 0;
      const reconcileMembership = () => {
        const now = Date.now();
        if (now - lastMembershipReconcileAt < 2000) return;
        lastMembershipReconcileAt = now;
        reconcileSession().catch(console.warn);
      };
      channel.on('broadcast', { event: 'partner_joined' }, ({ payload }: { payload: any }) => {
        if (!payload) return;
        if (payload.sourceUserId === userRef.current?.id) return;
        reconcileMembership();
        announceProStatus(channel, { force: true });
        // Partner may already be Pro without a fresh broadcast.
        if (activeSessionIdRef.current) {
          verifyPartnerProGrant(activeSessionIdRef.current, { force: true });
        }
      });

      // A member left the group drive; the rest continue. Sender
      // must be that member (roster-bound) — reconcile then shrinks
      // the roster, drops their puck, and re-derives the legacy
      // partner/selection. The heartbeat is the backstop if this
      // broadcast is missed.
      channel.on('broadcast', { event: 'participant_left' }, ({ payload }: { payload: any }) => {
        if (!payload || isDuplicate(payload.eventId)) return;
        if (!isFromParticipant(payload.sourceUserId)) return;
        reconcileMembership();
        // Payer may have left: re-verify so the server grace grant
        // (to session end) replaces the payer-present grant.
        if (activeSessionIdRef.current) {
          verifyPartnerProGrant(activeSessionIdRef.current, { force: true });
        }
        // Leaver was holding the music lease: backdate tick
        // silence so the deterministic election claims promptly
        // instead of waiting out the full silence window.
        if (
          musicRef.current.tickAuthorityUserId === payload.sourceUserId &&
          musicRef.current.isPlaying
        ) {
          lastAuthorityTickAtRef.current = Date.now() - 6_000;
        }
        // Leaver was still expected in my outgoing handshake:
        // stop waiting for their ready.
        const hs = outgoingHandshake();
        if (
          hs &&
          !hs.started &&
          musicRef.current.tickAuthorityUserId === userRef.current?.id
        ) {
          applyHandshakeDecision(
            hs,
            recordDeclined(hs, payload.sourceUserId, expectedReceiverIds(), Date.now())
          );
        }
      });

      // Host code controls, mirrored to the group so every phone
      // shows the current code/lock state. Only the roster host may
      // move these; reconcile/heartbeat carry the same truth.
      const isFromHost = (senderId: unknown): boolean =>
        typeof senderId === 'string' &&
        participantsRef.current.some(
          (r) => r.userId === senderId && r.role === 'host'
        );
      channel.on('broadcast', { event: 'code_rotated' }, ({ payload }: { payload: any }) => {
        if (!payload || isDuplicate(payload.eventId)) return;
        if (!isFromHost(payload.sourceUserId)) return;
        if (typeof payload.code !== 'string' || payload.code.length !== 6) return;
        dispatch({
          type: 'UPDATE_SESSION_LIFECYCLE',
          payload: { code: payload.code },
        });
      });
      channel.on('broadcast', { event: 'code_lock_changed' }, ({ payload }: { payload: any }) => {
        if (!payload || isDuplicate(payload.eventId)) return;
        if (!isFromHost(payload.sourceUserId)) return;
        if (typeof payload.locked !== 'boolean') return;
        dispatch({
          type: 'UPDATE_SESSION_LIFECYCLE',
          payload: { codeLocked: payload.locked },
        });
      });

      // ── Group Pro grant (any member pays, group rides free) ─────────────
      // R3-1: the broadcast is only a HINT. Sender-bound like every
      // other handler, then the backend verifies against the
      // webhook-fed pro_entitlements table — a claimed expiry alone
      // unlocks nothing, so two free users cannot unlock each other.
      channel.on('broadcast', { event: 'pro_status' }, ({ payload }: { payload: any }) => {
        if (!payload || typeof payload !== 'object') return;
        if (!isFromPartner(payload.sourceUserId)) return;
        partnerProGrantHint(activeSessionIdRef.current);
      });

      // ── Navigation ended (partner arrived or stopped) ───────────
      // Notification only: the receiver's own navigation is theirs to
      // end. Own broadcasts are ignored by sender id (the channel is
      // also configured self: false, this is belt-and-braces like the
      // other handlers).
      channel.on('broadcast', { event: 'navigation_ended' }, ({ payload }: { payload: any }) => {
        if (!payload || isDuplicate(payload.eventId)) return;
        const { reason, byUserId, byName, destinationName, journeyKind } = payload as {
          reason?: string;
          byUserId?: string;
          byName?: string;
          destinationName?: string;
          journeyKind?: string;
        };
        if (!isFromPartner(byUserId)) return;
        // Offline, the two signals share one queue slot and only this
        // one arrives.
        if (byUserId) dispatch({ type: 'WITHDRAW_NAV_INVITE', payload: byUserId });
        const name = byName || partnerRef.current?.displayName || 'Partner';
        notify({
          id: payload.eventId || `nav-ended-${Date.now()}`,
          type: 'session',
          priority: 'high',
          title: 'Navigation Ended',
          message:
            reason === 'arrived'
              ? journeyKind === 'meet'
                ? `${name} arrived at your location`
                : destinationName
                  ? `${name} arrived at ${destinationName}`
                  : `${name} arrived at the destination`
              : `${name} ended navigation`,
          duration: 6000,
        });
        interruptionEvent(
          'route_changed',
          reason === 'arrived'
            ? journeyKind === 'meet'
              ? 'arrived at your location'
              : destinationName
                ? `arrived at ${destinationName}`
                : 'arrived at the destination'
            : 'ended navigation',
          payload.eventId || `nav-ended:${Date.now()}`,
          { actorId: byUserId, actorName: name }
        );
      });

      // ── Vibe sent ─────────────────────────────────────────────
      // Targeting: absent target = Everyone (old builds too); a
      // vibe targeted at another member is dropped BEFORE sound/
      // throttle/notification so it never buzzes the wrong car.
      channel.on('broadcast', { event: 'vibe_sent' }, ({ payload }) => {
        const sourceUserId = (payload as { sourceUserId?: unknown } | null)?.sourceUserId;
        if (!isFromPartner(sourceUserId)) return;
        const targetUserId = normalizeVibeTarget(
          (payload as { targetUserId?: unknown } | null)?.targetUserId
        );
        if (!vibeIsForMe(targetUserId, userRef.current?.id)) return;
        if (targetUserId && targetUserId === sourceUserId) return;
        if (isDuplicate((payload as { eventId?: string } | null)?.eventId)) return;
        // Partner text is untrusted input into <Text> (sanitizePartnerVibe).
        const vibe = sanitizePartnerVibe(payload, 'vibeEmoji');
        if (!vibe) return;
        if (!vibeAllowed(typeof sourceUserId === 'string' ? sourceUserId : '')) return;
        playVibeSound(categorizeVibe(vibe.emoji || undefined, vibe.message || undefined));
        const sender = rosterRecordFor(sourceUserId);
        dispatch({
          type: 'SET_LAST_VIBE',
          payload: {
            id: `vibe-${Date.now()}`,
            type: vibe.message ? 'message' : 'vibe',
            emoji: vibe.emoji,
            message: vibe.message || undefined,
            fromName: rosterNameFor(sourceUserId, vibe.userName),
            fromUserId: typeof sourceUserId === 'string' ? sourceUserId : null,
            fromColorIndex: sender?.colorIndex ?? null,
            targetedAtMe: Boolean(targetUserId),
          },
        });
        interruptionEvent(
          'vibe_message',
          vibe.message || (vibe.emoji ? `${vibe.emoji} vibe` : null),
          (payload as { eventId?: string } | null)?.eventId ||
            `vibe:${typeof sourceUserId === 'string' ? sourceUserId : ''}:${vibe.emoji ?? ''}:${vibe.message ?? ''}:${Math.floor(Date.now() / 15000)}`,
          {
            actorId: typeof sourceUserId === 'string' ? sourceUserId : null,
            actorName: vibe.userName,
            audience: targetUserId
              ? 'targeted'
              : participantsRef.current.length > 2
                ? 'everyone'
                : undefined,
          }
        );
      });

      // ── Quick message ─────────────────────────────────────────
      channel.on('broadcast', { event: 'quick_message' }, ({ payload }) => {
        const sourceUserId = (payload as { sourceUserId?: unknown } | null)?.sourceUserId;
        if (!isFromPartner(sourceUserId)) return;
        const targetUserId = normalizeVibeTarget(
          (payload as { targetUserId?: unknown } | null)?.targetUserId
        );
        if (!vibeIsForMe(targetUserId, userRef.current?.id)) return;
        if (targetUserId && targetUserId === sourceUserId) return;
        if (isDuplicate((payload as { eventId?: string } | null)?.eventId)) return;
        const note = sanitizePartnerVibe(payload, 'emoji');
        if (!note || !note.message) return;
        if (!vibeAllowed(typeof sourceUserId === 'string' ? sourceUserId : '')) return;
        playVibeSound(categorizeVibe(note.emoji || undefined, note.message));
        const sender = rosterRecordFor(sourceUserId);
        dispatch({
          type: 'SET_LAST_VIBE',
          payload: {
            id: `msg-${Date.now()}`,
            type: 'message',
            emoji: note.emoji || '💬',
            message: note.message,
            fromName: rosterNameFor(sourceUserId, note.userName),
            fromUserId: typeof sourceUserId === 'string' ? sourceUserId : null,
            fromColorIndex: sender?.colorIndex ?? null,
            targetedAtMe: Boolean(targetUserId),
          },
        });
        interruptionEvent(
          'vibe_message',
          note.message,
          (payload as { eventId?: string } | null)?.eventId ||
            `msg:${typeof sourceUserId === 'string' ? sourceUserId : ''}:${note.message}:${Math.floor(Date.now() / 15000)}`,
          {
            actorId: typeof sourceUserId === 'string' ? sourceUserId : null,
            actorName: note.userName,
            audience: targetUserId
              ? 'targeted'
              : participantsRef.current.length > 2
                ? 'everyone'
                : undefined,
          }
        );
      });

      // ── Session Decision (continuation / termination broadcast) ──
      channel.on('broadcast', { event: 'session_decision' }, async ({ payload }) => {
        if (!payload) return;
        const { action, leaseExpiresAt, maxExpiresAt, scheduledEndAt, checkinId, userName, sourceUserId } = payload as {
          action: string;
          leaseExpiresAt?: string;
          maxExpiresAt?: string;
          scheduledEndAt?: string | null;
          checkinId?: string;
          userName?: string;
          sourceUserId?: string;
        };
        // Only the paired partner may end/extend this drive
        // (audit F7: a forged end_now locked the victim out of a
        // still-active session). Older builds that don't send
        // sourceUserId are ignored here; the heartbeat and
        // postgres_changes backstops still converge session end.
        if (!isFromPartner(sourceUserId)) return;
        if (isDuplicate((payload as { eventId?: string }).eventId)) return;
        // S28: extend/schedule-end is host-only (backend enforces;
        // a non-host broadcast is forged or from an old build and
        // must not move this phone's lease view). Exception: a
        // stand-in keep_6h from an online member while the host
        // has been silent >10min, judged on this phone's roster
        // and the pre-extend end time. Schedule-end never gets
        // the exception. Heartbeat / reconcile carry the server
        // truth if roster lagged here.
        if (action === 'end_1h' || action === 'end_2h') {
          if (!isFromHost(sourceUserId)) return;
        } else if (action === 'keep_6h' && !isFromHost(sourceUserId)) {
          const currentEnd = sessionRef.current
            ? driveEndInfo(sessionRef.current, Date.now())
            : null;
          if (
            !canStandInExtend({
              roster: participantsRef.current,
              userId: sourceUserId,
              nowMs: Date.now(),
              endsAtMs: currentEnd?.endsAtMs ?? null,
            })
          ) {
            return;
          }
        } else if (action !== 'end_now' && action !== 'keep_6h') {
          return;
        }

        if (action === 'end_now') {
          // R2-8: do not clear the session on broadcast alone. The
          // legit flow broadcasts just before its PATCH lands, so
          // confirm against the server after a short delay (one
          // retry): if the server still shows the drive active,
          // this end_now was forged/desynced and clearing would
          // lock this device out of a live session. If the server
          // cannot be reached at all, fall back to clearing — the
          // heartbeat could not converge a dead network either.
          const endingSessionId = activeSessionIdRef.current;
          let confirmedEnded = !endingSessionId;
          let serverReachable = false;
          for (let attempt = 0; attempt < 2 && !confirmedEnded; attempt++) {
            await new Promise((r) => setTimeout(r, 2500));
            if (activeSessionIdRef.current !== endingSessionId) return;
            try {
              const res = await authFetch(`/api/sessions/${endingSessionId}`);
              if (res.ok) {
                serverReachable = true;
                const serverSession = (await res.json()) as { status?: string };
                if (serverSession.status === 'ended') confirmedEnded = true;
              } else if (res.status === 404 || res.status === 410) {
                serverReachable = true;
                confirmedEnded = true;
              }
            } catch {
              // unreachable: retry once, then fall back below
            }
          }
          if (!confirmedEnded && serverReachable) {
            console.warn('[session_decision] end_now not confirmed by server; ignoring');
            return;
          }
          if (activeSessionIdRef.current !== endingSessionId) return;
          notify({
            id: `session-ended-${Date.now()}`,
            type: 'session',
            priority: 'critical',
            title: 'Drive Ended',
            message: `${userName || 'Your partner'} ended the driving session.`,
            duration: 5000,
          });
          interruptionEvent('partner_ended', null, `ended:${endingSessionId}`, {
            actorId: sourceUserId,
            actorName: userName,
          });
          await closeEndedDrive();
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

        const endsAt = Date.parse(leaseExpiresAt ?? '');
        notify({
          id: `session-decision-${Date.now()}`,
          type: 'session',
          priority: 'normal',
          title: 'Session Updated',
          message:
            action === 'keep_6h'
              ? `${rosterNameFor(sourceUserId, userName || 'A driver')} extended the drive${
                  Number.isFinite(endsAt) ? ` until ${clockLabel(endsAt)}` : ''
                }.`
              : `${userName || 'The host'} set the drive to end in ${action === 'end_1h' ? '1 hour' : '2 hours'}.`,
          duration: 4000,
        });
      });

      // ── Sync probe (PR-2 zombie detection) ────────────────────
      // Foreground return probes the socket with a broadcast; the
      // partner acks. Send-resolution alone proves the socket took
      // the frame; the ack also proves the partner path is alive.
      channel.on('broadcast', { event: 'sync_probe' }, ({ payload }) => {
        const senderId = (payload as { sourceUserId?: unknown })?.sourceUserId;
        if (!isFromPartner(senderId)) return;
        channel.send({
          type: 'broadcast',
          event: 'sync_probe_ack',
          payload: { sourceUserId: userRef.current?.id },
        }).catch(() => {});
      });
      channel.on('broadcast', { event: 'sync_probe_ack' }, ({ payload }) => {
        const senderId = (payload as { sourceUserId?: unknown })?.sourceUserId;
        if (!isFromPartner(senderId)) return;
        // Proves the link, not a position: the stored-position poll
        // must stay available.
        lastSyncSuccessAtRef.current = Date.now();
      });

      // ── Authoritative Session Reconciliation ──────────────────
      const reconcileSession = async () => {
        if (channelRef.current !== channel) return;
        // Music-state and route-proposal catch-ups are independent of the
        // session response — fire them NOW, in parallel with it. They
        // used to run strictly after (three sequential round-trips
        // before partner/destination/music state settled on every
        // subscribe and reconnect); their results are consumed below in
        // the original order.
        const musicResPromise = authFetch(`/api/sessions/${sessionId}/music-state`).catch(() => null);
        const routeResPromise = authFetch(`/api/sessions/${sessionId}/route-proposals/active`).catch(() => null);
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
            destinationName?: string | null;
            destinationLat?: number | null;
            destinationLng?: number | null;
            destinationVersion?: number;
            destinationSetBy?: string | null;
            destinationSetAt?: string | null;
            participants?: unknown;
            maxParticipants?: number;
            codeLocked?: boolean;
            joinsLocked?: boolean;
            hostId?: string;
          };

          if (channelRef.current !== channel) return;

          if (serverSession.status === 'ended') {
            notify({
              id: `drive-ended-${Date.now()}`,
              type: 'session',
              priority: 'critical',
              title: 'Drive Ended',
              message: driveEndedByClockText(serverSession.terminationReason) ?? 'Driving session ended.',
              duration: 5000,
            });
            interruptionEvent(
              'partner_ended',
              driveEndedByClockText(serverSession.terminationReason),
              `ended:${sessionId}`,
              driveEndedActorOpts()
            );
            await closeEndedDrive();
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

          // Roster convergence (group drives): participants[] is
          // membership truth. A backend without it yet synthesises
          // the legacy pair, so sender binding and chips work the
          // same either way. Code/lock/capacity ride along.
          const rosterEntries = normalizeRosterEntries(
            serverSession.participants
          );
          const effectiveEntries =
            rosterEntries.length > 0
              ? rosterEntries
              : legacyRosterEntries({
                  creatorId: serverSession.creatorId,
                  creatorName: serverSession.creatorName,
                  partnerId: serverSession.partnerId,
                  partnerName: serverSession.partnerName,
                });
          if (effectiveEntries.length > 0) {
            dispatch({
              type: 'SET_PARTICIPANTS',
              payload: {
                entries: effectiveEntries,
                maxParticipants: serverSession.maxParticipants,
              },
            });
          }
          // Only dispatch on a real change: session identity churn
          // re-runs every session-keyed effect for nothing.
          const hostChanged =
            !!serverSession.hostId &&
            sessionRef.current?.hostId !== serverSession.hostId;
          const codeChanged =
            !!serverSession.code &&
            sessionRef.current?.code !== serverSession.code;
          const serverJoinsLocked =
            serverSession.joinsLocked ?? serverSession.codeLocked;
          const lockChanged =
            typeof serverJoinsLocked === 'boolean' &&
            sessionRef.current?.codeLocked !== serverJoinsLocked;
          if (codeChanged || lockChanged || hostChanged) {
            dispatch({
              type: 'UPDATE_SESSION_LIFECYCLE',
              payload: {
                ...(codeChanged ? { code: serverSession.code } : null),
                ...(lockChanged ? { codeLocked: serverJoinsLocked } : null),
                ...(hostChanged ? { hostId: serverSession.hostId } : null),
              },
            });
          }

          // Legacy partner = first other member. From the roster
          // when present (correct after the first joiner leaves a
          // group); the mirrored creator/partner fields otherwise.
          const rosterPartner =
            effectiveEntries.find((e) => e.userId !== userId) ?? null;
          const partnerId = rosterPartner
            ? rosterPartner.userId
            : isCreator
              ? serverSession.partnerId
              : serverSession.creatorId;
          const partnerName = rosterPartner
            ? rosterPartner.displayName
            : isCreator
              ? serverSession.partnerName ?? 'Driver'
              : serverSession.creatorName;
          // Everyone left: converge the partner slot down instead of
          // showing a departed driver as live forever.
          if (!partnerId && partnerRef.current) {
            dispatch({ type: 'SET_PARTNER', payload: null });
          }

          // Authoritative destination catch-up: the server row is the source of truth.
          // This is what guarantees a joiner (or a reconnected driver) ends up with the
          // shared destination even if every realtime broadcast was missed — previously
          // delivery depended entirely on one-shot broadcasts racing the subscription.
          // A reply that left the server before a change already shown
          // here (or before my own save) must not undo it.
          const destinationIsNews = serverRowIsNews(
            destinationSyncRef.current,
            serverSession.destinationVersion
          );
          if (!destinationIsNews) {
            // keep what is shown
          } else if (
            serverSession.destinationName &&
            typeof serverSession.destinationLat === 'number' &&
            typeof serverSession.destinationLng === 'number'
          ) {
            const serverDest = {
              name: serverSession.destinationName,
              lat: serverSession.destinationLat,
              lng: serverSession.destinationLng,
            };
            const current = myDestinationRef.current;
            if (sameDestination(current, serverDest)) {
              dispatch({
                type: 'SET_DESTINATION_SERVER_VERSION',
                payload: serverVersionOf(serverSession.destinationVersion),
              });
            } else {
              dispatch({
                type: 'SET_MY_DESTINATION',
                payload: {
                  destination: serverDest,
                  version: serverSession.destinationVersion,
                  serverVersion: serverSession.destinationVersion,
                  lastChange: serverSession.destinationSetBy
                    ? {
                        userId: serverSession.destinationSetBy,
                        displayName:
                          effectiveEntries.find(
                            (e) => e.userId === serverSession.destinationSetBy
                          )?.displayName ?? 'Driver',
                        atMs: serverSession.destinationSetAt
                          ? new Date(serverSession.destinationSetAt).getTime()
                          : Date.now(),
                        kind: 'set' as const,
                      }
                    : undefined,
                },
              });
              // Catch-up path: a destination changed while we were
              // backgrounded/offline and the broadcast was missed.
              // Foreground reconciles are suppressed by policy.
              if (current) {
                interruptionEvent(
                  'destination_changed',
                  serverDest.name,
                  `dest-reconcile:${serverSession.destinationVersion ?? serverDest.name}`,
                  unknownActorOpts()
                );
              }
            }
          } else if (
            serverSession.destinationName == null &&
            (serverSession.destinationVersion ?? 0) > 0 &&
            myDestinationRef.current &&
            serverSession.status === 'active'
          ) {
            // A destination existed on the server (version > 0) and is now cleared —
            // e.g. partner cleared it while we were offline. Trust the server.
            // (Version 0 + no name means one was never saved; a just-set local
            // destination whose save is still in flight must not be wiped.)
            dispatch({
              type: 'SET_MY_DESTINATION',
              payload: {
                destination: null,
                serverVersion: serverSession.destinationVersion,
                lastChange: serverSession.destinationSetBy
                  ? {
                      userId: serverSession.destinationSetBy,
                      displayName:
                        effectiveEntries.find(
                          (e) => e.userId === serverSession.destinationSetBy
                        )?.displayName ?? 'Driver',
                      atMs: serverSession.destinationSetAt
                        ? new Date(serverSession.destinationSetAt).getTime()
                        : Date.now(),
                      kind: 'cleared' as const,
                    }
                  : undefined,
              },
            });
            interruptionEvent(
              'destination_changed',
              'destination cleared',
              `dest-clr-reconcile:${serverSession.destinationVersion ?? ''}`,
              unknownActorOpts()
            );
          }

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
                channelRef.current,
                handleMyLocationUpdate
              );
              // Catch-up: member locations used to depend entirely on
              // live broadcasts arriving while subscribed — miss that
              // window and the marker never appeared. The persisted
              // session_locations rows (written every 15s by each
              // member's own device) seed every puck until live ticks
              // take over: ONE .in() query for the whole roster.
              const otherIds = effectiveEntries
                .map((e) => e.userId)
                .filter((id) => id !== userId);
              supabase
                .from('session_locations')
                .select('user_id, latitude, longitude, updated_at')
                .eq('session_id', sessionId)
                .in('user_id', otherIds.length > 0 ? otherIds : [partnerId])
                .then(({ data }) => {
                  if (!Array.isArray(data)) return;
                  for (const row of data) {
                    if (
                      typeof row.latitude !== 'number' ||
                      typeof row.longitude !== 'number'
                    ) {
                      continue;
                    }
                    // Row time, not receipt time (D3): staleness
                    // starts from the truth, not from 0.
                    const rowTs = row.updated_at
                      ? Date.parse(row.updated_at)
                      : NaN;
                    const fixAt = admitFix(
                      fixGatesRef.current,
                      String(row.user_id),
                      rowTs,
                      Date.now(),
                      false
                    );
                    if (fixAt === null) continue;
                    if (row.user_id === partnerId) {
                      advancePartnerFixWatermark(fixAt);
                      dispatch({
                        type: 'SET_PARTNER_LOCATION',
                        payload: {
                          latitude: row.latitude,
                          longitude: row.longitude,
                          fixAt,
                        },
                      });
                      schedulePartnerDisconnectCheck(fixAt);
                    } else if (typeof row.user_id === 'string') {
                      applyMemberFix(row.user_id, row.latitude, row.longitude, {
                        fixAt,
                      });
                    }
                  }
                })
                .then(undefined, () => {
                  // Catch-up is best-effort; live broadcasts remain primary.
                });
              if (myDestinationRef.current && isCreator) {
                broadcastDestinationSet(
                  channelRef.current,
                  myDestinationRef.current,
                  userRef.current?.displayName || 'Driver',
                  userId,
                  destinationSyncRef.current.destinationServerVersion
                );
              }
            }
          }

          // Authoritative Music State Reconnection Catch-up
          try {
            const musicRes = await musicResPromise;
            if (musicRes && musicRes.ok) {
              const musicSnap = await musicRes.json();
              if (musicSnap.active && musicSnap.state) {
                const s = musicSnap.state;
                musicSaverRef.current?.learn(sessionId, Number(s.revision));
                const saved = readSavedMusic(s, {
                  currentSeq: musicEventSeqRef.current,
                  serverNowMs: Date.now() + clockOffsetMsRef.current,
                });
                const muted =
                  s.lastRequestedByUserId !== userId &&
                  mutedMusicSendersRef.current.includes(s.lastRequestedByUserId);
                // Only news is applied: a phone that merely lost its
                // connection keeps playing what it has.
                if (saved.news && !muted) {
                  musicRevisionRef.current = saved.seq;
                  musicEventSeqRef.current = saved.seq;
                  lastReceivedTickSeqRef.current = 0;
                  localTickSequenceRef.current = 0;
                  dispatch({ type: 'SET_MUSIC_REVISION', payload: saved.seq });

                  // Late-join snapshot metadata is partner-supplied
                  // too (R2-1/R2-7): same strict validation as the
                  // invite path, and its audioUrl is never fetched
                  // (F5) — canonical resolution only, below.
                  const snapshotSong = sanitizePartnerSong(s.songMetadata);
                  if (snapshotSong) {
                  const nowServerMs = Date.now() + clockOffsetMsRef.current;
                  const isSameSong = musicRef.current.currentSong?.id === s.songId;

                  // Reconnect snapshot: who asked for this song rides
                  // the state (lastRequestedByUserId), not the song
                  // metadata — without it "Added by …" vanished after
                  // a reconnect until the next song change.
                  dispatch({
                    type: 'SET_CURRENT_SONG',
                    payload: {
                      ...snapshotSong,
                      ...(typeof s.lastRequestedByUserId === 'string' &&
                      s.lastRequestedByUserId
                        ? { addedByUserId: s.lastRequestedByUserId }
                        : null),
                    },
                  });
                  dispatch({ type: 'SET_TICK_AUTHORITY', payload: s.playbackAuthorityUserId });
                  dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: saved.eventId });

                  // Load this phone's own copy unless it is loaded already.
                  const transportAtSnapshot = lastTransportRef.current;
                  const stopEpoch = audioService.getStopEpoch();
                  const overtaken = () =>
                    musicRef.current.activeEventId !== saved.eventId ||
                    audioService.getStopEpoch() !== stopEpoch ||
                    (lastTransportRef.current !== transportAtSnapshot &&
                      lastTransportRef.current.kind === 'pause');
                  const loadSnapshotSong = async (): Promise<boolean> => {
                    const active = audioService.getActiveTrack();
                    if (active && active.songId === s.songId && active.status !== 'error') return true;
                    return audioService.prepareTrack(
                      await resolveReceiverTrack(snapshotSong, backendCrossMatchSearchers())
                    );
                  };
                  const snapshotStarted = (started: boolean) => {
                    if (overtaken()) return;
                    dispatch({ type: 'SET_PLAYING', payload: started });
                    dispatch({ type: 'SET_SYNC_STATUS', payload: started ? 'synced' : 'error' });
                  };

                  // Handle future scheduled start
                  if (typeof s.startAtServerMs === 'number' && s.startAtServerMs > nowServerMs) {
                    dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: s.positionMs } });
                    dispatch({ type: 'SET_PLAYING', payload: false });
                    dispatch({ type: 'SET_SYNC_STATUS', payload: 'syncing' });
                    await loadSnapshotSong();
                    if (!overtaken()) {
                      if (scheduledStartTimerRef.current) {
                        clearTimeout(scheduledStartTimerRef.current);
                      }
                      const ownPath = playbackPathKind(audioService.getActiveTrack());
                      const serverNow = () => Date.now() + clockOffsetMsRef.current;
                      scheduledStartTimerRef.current = setTimeout(async () => {
                        scheduledStartTimerRef.current = null;
                        if (overtaken()) return;
                        snapshotStarted(
                          await audioService.playPreparedAudio(
                            s.songId,
                            scheduledPlayPositionMs(s.positionMs, s.startAtServerMs, serverNow(), ownPath)
                          )
                        );
                      }, scheduledFireDelayMs(s.startAtServerMs, serverNow(), ownPath));
                    }
                  } else if (s.isPlaying) {
                    // Playback was active: extrapolate position from server
                    // timestamp, read again after any (slow) load.
                    const positionNow = () =>
                      s.positionMs +
                      (saved.playingFromMs !== null
                        ? Math.max(0, Date.now() + clockOffsetMsRef.current - saved.playingFromMs)
                        : 0);
                    const activeTrack = audioService.getActiveTrack();

                    if (isSameSong && activeTrack && activeTrack.songId === s.songId && activeTrack.status !== 'error') {
                      const localPos = await audioService.getPosition();
                      if (Math.abs(positionNow() - localPos) > 1200) {
                        await audioService.seekAudio(positionNow());
                      }
                      snapshotStarted(
                        musicRef.current.isPlaying ||
                          (!overtaken() && (await audioService.resumeAudio()))
                      );
                    } else {
                      const loaded = await loadSnapshotSong();
                      if (!overtaken()) {
                        snapshotStarted(
                          loaded && (await audioService.playPreparedAudio(s.songId, positionNow()))
                        );
                      }
                    }
                    if (!overtaken()) {
                      dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: positionNow() } });
                    }
                  } else {
                    // Playback was paused: restore exact paused position
                    const activeTrack = audioService.getActiveTrack();
                    if (isSameSong && activeTrack && activeTrack.songId === s.songId) {
                      if (musicRef.current.isPlaying) {
                        await audioService.pauseAudio();
                      }
                      const localPos = await audioService.getPosition();
                      if (Math.abs(s.positionMs - localPos) > 600) {
                        await audioService.seekAudio(s.positionMs);
                      }
                    } else {
                      await loadSnapshotSong();
                      await audioService.seekAudio(s.positionMs);
                    }

                    dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: s.positionMs } });
                    dispatch({ type: 'SET_PLAYING', payload: false });
                    dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
                  }
                }
              }
              }
            }
          } catch (mErr) {
            console.warn('[reconcileSession] music-state catchup error:', mErr);
          }

          // Authoritative Active Route Proposal Reconnection Catch-up
          try {
            const routeRes = await routeResPromise;
            if (routeRes && routeRes.ok) {
              const routeSnap = await routeRes.json();
              if (routeSnap.proposal) {
                const p = routeSnap.proposal;
                const createdBy = p.createdBy || p.proposerUserId;
                if (createdBy !== userId && p.status === 'pending') {
                  const routeSummaryObj = typeof p.routeSummary === 'object' ? p.routeSummary : {};
                  const summaryText = p.alternativeRouteSummary || routeSummaryObj.summary || 'Alternative Route';
                  const deltaDist = p.deltaDistanceMeters ?? routeSummaryObj.deltaDistanceMeters ?? 0;
                  const deltaDur = p.deltaDurationSeconds ?? routeSummaryObj.deltaDurationSeconds ?? 0;

                  dispatch({
                    type: 'SET_ROUTE_PROPOSAL',
                    payload: {
                      id: p.id,
                      proposalId: p.id,
                      sessionId,
                      proposerId: createdBy,
                      proposerUserId: createdBy,
                      proposerName: p.proposerName || 'Partner',
                      destinationName: p.destinationName || myDestinationRef.current?.name || 'Destination',
                      // Route identity rides inside route_summary on the
                      // backend record — restore it so "Keep New Route" can
                      // match after a reconnect too.
                      routeId: routeSummaryObj.routeId ?? p.routeId,
                      routeTitle: routeSummaryObj.routeTitle ?? p.routeTitle,
                      alternativeRouteSummary: summaryText,
                      corridorRoads: Array.isArray(routeSummaryObj.corridorRoads)
                        ? routeSummaryObj.corridorRoads
                        : Array.isArray(p.corridorRoads)
                          ? p.corridorRoads
                          : undefined,
                      routeSummary: {
                        summary: summaryText,
                        distanceMeters: routeSummaryObj.distanceMeters ?? p.distanceMeters ?? 0,
                        durationSeconds: routeSummaryObj.durationSeconds ?? p.durationSeconds ?? 0,
                        deltaDistanceMeters: deltaDist,
                        deltaDurationSeconds: deltaDur,
                      },
                      deltaDistanceMeters: deltaDist,
                      deltaDurationSeconds: deltaDur,
                      expiresAt: p.expiresAt,
                      destinationVersion: serverVersionOf(p.destinationVersion) ?? undefined,
                      expiresAtMs: p.expiresAt
                        ? proposalDeadline(
                            Date.parse(p.expiresAt) - (Date.now() + clockOffsetMsRef.current),
                            Date.now()
                          )
                        : proposalDeadline(undefined, Date.now()),
                      createdAt: p.createdAt ? new Date(p.createdAt).getTime() : Date.now(),
                      status: p.status,
                    },
                  });
                }
              }
            }
          } catch (rErr) {
            console.warn('[reconcileSession] route-proposal catchup error:', rErr);
          }
        } catch (err) {
          console.warn('[session-reconciliation] error:', err);
        }
      };

      // ── Sessions DB changes (partner joined / session ended / lifecycle updated) ──
      // realtime-js THROWS when postgres_changes callbacks are added to
      // a channel that is already joined/joining. If supabase.channel()
      // handed back such a stale instance (see the pre-clean above),
      // this registration is where it surfaces — contain it here so it
      // can never escape into callers (session recovery used to read
      // that throw as a network failure and block the app behind a
      // "Connection Error" screen).
      let channelPoisoned = false;
      reconcileRef.current = { sessionId, run: reconcileSession };

      try {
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
              message: driveEndedByClockText(newRec.termination_reason) ?? 'Driving session ended.',
              duration: 5000,
            });
            interruptionEvent(
              'partner_ended',
              driveEndedByClockText(newRec.termination_reason),
              `ended:${sessionId}`,
              driveEndedActorOpts()
            );
            await closeEndedDrive();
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
                  userRef.current?.id || '',
                  destinationSyncRef.current.destinationServerVersion
                );
              }
            }
          }
        }
      );
      // Group membership changes (members 3-5 joining/leaving) do
      // not move sessions.partner_id, so the sessions listener above
      // cannot see them. Watch the roster table itself; reconcile
      // remains the convergence path, and if the table is not in
      // the realtime publication this simply never fires — the
      // partner_joined/participant_left broadcasts and the 20s
      // heartbeat still converge membership.
      channel.on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'session_participants',
          filter: `session_id=eq.${sessionId}`,
        },
        () => {
          if (channelRef.current !== channel) return;
          reconcileSession().catch(console.warn);
        }
      );
      } catch (err) {
        channelPoisoned = true;
        console.warn('[setupChannel] postgres_changes registration failed:', err);
      }

      if (channelPoisoned) {
        // Recycle the stale channel and retry once its removal has
        // landed. Session state and partner presence do not depend on
        // this succeeding — REST state + the heartbeat converge them —
        // so returning null here is safe for every caller.
        void supabase.removeChannel(channel);
        if (channelRef.current === channel) {
          channelRef.current = null;
          setActiveChannel(null);
        }
        setTimeout(() => {
          if (!channelRef.current && activeSessionIdRef.current === sessionId) {
            setupChannelRef.current?.(sessionId, userId);
          }
        }, 1200);
        return null;
      }

      // ── Heartbeat and Lifecycle Monitor (every 20s) ───────────
      // 20s (was 45s): the heartbeat is the backstop that converges
      // every piece of server truth — partner join, partner name, and
      // above all session end — whenever a realtime event is missed.
      // At 45s a missed end broadcast left the partner sitting in a
      // dead drive for the better part of a minute; 20s bounds that
      // worst case while staying trivially inside the rate limits.
      // PR #40: self-scheduling with an in-flight guard, an 8s hard
      // budget, and failure backoff. The old setInterval(20s) +
      // authFetch's 30s default stacked overlapping heartbeats on a
      // dead link — each one also paying token/keystore work — and
      // competed with music/search traffic for the same weak pipe.
      // Generation guard: a rebuilt channel's heartbeat supersedes
      // the old one (which stops), but the CURRENT generation never
      // stops just because channelRef moved — heartbeat is
      // session-scoped REST, independent of the socket (PR-2).
      const heartbeatGeneration = ++heartbeatGenerationRef.current;
      // The drive ended on the server. Stopping sharing takes a
      // moment; a drive started meanwhile must not be torn down.
      const closeEndedDrive = async () => {
        await locationService.stopLocationTracking();
        if (activeSessionIdRef.current !== sessionId) return;
        audioService.unloadAudio();
        if (channelRef.current) {
          supabase.removeChannel(channelRef.current);
          channelRef.current = null;
          setActiveChannel(null);
        }
        dispatch({ type: 'CLEAR_SESSION' });
      };
      const heartbeat = createHeartbeatLoop<{
        status: string;
        terminationReason?: string;
        leaseExpiresAt?: string;
        maxExpiresAt?: string;
        scheduledEndAt?: string | null;
        checkinId?: string;
        partnerId?: string | null;
        partnerName?: string | null;
        partnerConnected?: boolean;
        participants?: unknown;
        maxParticipants?: number;
        codeLocked?: boolean;
        joinsLocked?: boolean;
        hostId?: string;
      }>({
        beat: () =>
          authFetch(`/api/sessions/${sessionId}/heartbeat`, {
            method: 'POST',
            timeoutMs: TIMEOUT_BUDGETS_MS.heartbeat,
          }),
        isCurrent: () =>
          heartbeatGeneration === heartbeatGenerationRef.current &&
          activeSessionIdRef.current === sessionId,
        delayMs: () => heartbeatDelayMs(heartbeatFailuresRef.current),
        // An answered-but-failed heartbeat counts toward the failure
        // streak too: two in a row with a dead socket is exactly the
        // 'offline' the status pill exists to say out loud (PR #22).
        onFailure: () => {
          heartbeatFailuresRef.current += 1;
          deriveConnectionQuality();
        },
        onHealthy: () => {
          heartbeatFailuresRef.current = 0;
          lastSyncSuccessAtRef.current = Date.now();
          deriveConnectionQuality();
          if (channelSubscribedRef.current && channelRef.current) {
            flushQueuedBroadcasts(channelRef.current);
          }
        },
        onGone: closeEndedDrive,
        onAnswer: async (data, live) => {

          // Roster convergence (group drives): the heartbeat is the
          // membership backstop when join/leave broadcasts and
          // postgres_changes are both missed. Identity-stable merge
          // makes an unchanged roster a no-op dispatch.
          const heartbeatEntries = normalizeRosterEntries(data.participants);
          if (heartbeatEntries.length > 0) {
            dispatch({
              type: 'SET_PARTICIPANTS',
              payload: {
                entries: heartbeatEntries,
                maxParticipants: data.maxParticipants,
              },
            });
          }
          const heartbeatJoinsLocked = data.joinsLocked ?? data.codeLocked;
          const heartbeatLockChanged =
            typeof heartbeatJoinsLocked === 'boolean' &&
            sessionRef.current?.codeLocked !== heartbeatJoinsLocked;
          const heartbeatHostChanged =
            !!data.hostId && sessionRef.current?.hostId !== data.hostId;
          if (heartbeatLockChanged || heartbeatHostChanged) {
            dispatch({
              type: 'UPDATE_SESSION_LIFECYCLE',
              payload: {
                ...(heartbeatLockChanged
                  ? { codeLocked: heartbeatJoinsLocked }
                  : null),
                ...(heartbeatHostChanged ? { hostId: data.hostId } : null),
              },
            });
          }
          const heartbeatPartner =
            heartbeatEntries.find((e) => e.userId !== userId) ?? null;
          if (heartbeatPartner) {
            data.partnerId = heartbeatPartner.userId;
            data.partnerName = heartbeatPartner.displayName;
            if (data.status === 'active') data.partnerConnected = true;
          } else if (heartbeatEntries.length > 0 && partnerRef.current) {
            // Roster says I am alone now: the legacy partner left.
            dispatch({ type: 'SET_PARTNER', payload: null });
          }

          // Presence self-heal: partner connection normally arrives
          // via the realtime PARTNER_JOINED broadcast. If the channel
          // never subscribed (e.g. its authorization policies are
          // missing server-side) that broadcast can never land, and
          // the UI would sit on "Waiting for partner" / "Solo
          // Session" while the server knows otherwise. The heartbeat
          // response now carries the server's truth; converge to it.
          if (data.partnerConnected && data.partnerId) {
            const currentPartner = partnerRef.current;
            // Converge the NAME as well as the connection: an early
            // reconcile could label the partner with the 'Driver'
            // fallback before the real name was resolvable, and the
            // old condition (not-connected / different-id only) could
            // never correct it afterwards — the creator saw their own
            // fallback name as the partner's for the whole drive.
            const nameDiffers =
              typeof data.partnerName === 'string' &&
              data.partnerName.length > 0 &&
              currentPartner?.displayName !== data.partnerName;
            if (!currentPartner?.isConnected || currentPartner.id !== data.partnerId || nameDiffers) {
              dispatch({
                type: 'PARTNER_CONNECTED',
                payload: {
                  id: data.partnerId,
                  displayName: data.partnerName ?? currentPartner?.displayName ?? 'Driver',
                },
              });
            }
          }

          // Server says the partner is gone: converge isConnected
          // down as well as up (PR #33, audit D3 — previously only
          // the true branch existed, so it could never go false).
          if (data.partnerConnected === false && partnerRef.current?.isConnected) {
            dispatch({ type: 'PARTNER_DISCONNECTED' });
          }

          // Persisted-location poll: the durable fallback for total
          // realtime-broadcast loss (dropped socket, carrier switch).
          // session_locations is written by the partner's device every
          // ~15s; reconcileSession used to be the ONLY reader, so a
          // socket that died mid-drive froze the partner marker for
          // the rest of the drive. The poll runs on the heartbeat's
          // existing 20s cadence and dispatches only when the row is
          // newer than the last broadcast fix — while broadcasts flow,
          // this is a single cheap SELECT that changes nothing.
          const pollPartnerId = data.partnerId ?? partnerRef.current?.id;
          const pollMemberIds = (
            heartbeatEntries.length > 0
              ? heartbeatEntries
              : participantsRef.current
          )
            .map((r) => r.userId)
            .filter((id) => id !== userId);
          const silentMemberIds = membersNeedingStoredFix(
            pollMemberIds.length > 0
              ? pollMemberIds
              : pollPartnerId
                ? [pollPartnerId]
                : [],
            fixReceivedAtRef.current,
            Date.now()
          );
          if (data.status === 'active' && silentMemberIds.length > 0) {
            try {
              // One .in() SELECT for the silent members; per-member
              // watermarks (legacy scalar + roster records) keep
              // stale rows from rewinding any puck.
              const { data: locRows } = await supabase
                .from('session_locations')
                .select('user_id, latitude, longitude, updated_at')
                .eq('session_id', sessionId)
                .in('user_id', silentMemberIds);
              if (Array.isArray(locRows)) {
                for (const locRow of locRows) {
                  if (
                    typeof locRow.latitude !== 'number' ||
                    typeof locRow.longitude !== 'number'
                  ) {
                    continue;
                  }
                  const rowTs = locRow.updated_at
                    ? Date.parse(locRow.updated_at)
                    : NaN;
                  // An unparseable updated_at still proves a fix
                  // arrived just now — receipt time stands in for
                  // the row's timestamp in the watermark.
                  const fixAt = admitFix(
                    fixGatesRef.current,
                    String(locRow.user_id),
                    rowTs,
                    Date.now(),
                    false
                  );
                  if (fixAt === null) continue;
                  if (locRow.user_id === pollPartnerId) {
                    if (fixAt > lastPartnerFixAtRef.current) {
                      advancePartnerFixWatermark(fixAt);
                      applyPartnerFix(locRow.latitude, locRow.longitude, {
                        fixAt,
                      });
                      schedulePartnerDisconnectCheck(fixAt);
                    }
                  } else if (typeof locRow.user_id === 'string') {
                    applyMemberFix(
                      locRow.user_id,
                      locRow.latitude,
                      locRow.longitude,
                      { fixAt }
                    );
                  }
                }
              }
            } catch {
              // Poll is best-effort; the next heartbeat retries.
            }
          }

          // The position poll above took time: still this drive?
          if (!live()) return;
          if (data.status === 'ended') {
            heartbeat.stop();
            notify({
              id: `session-ended-${Date.now()}`,
              type: 'session',
              priority: 'critical',
              title: 'Drive Ended',
              message: driveEndedByClockText(data.terminationReason) ?? 'Driving session ended.',
              duration: 5000,
            });
            interruptionEvent(
              'partner_ended',
              driveEndedByClockText(data.terminationReason),
              `ended:${sessionId}`,
              driveEndedActorOpts()
            );
            await closeEndedDrive();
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
        },
      });
      heartbeatControlRef.current = { sessionId, kick: heartbeat.kick };
      heartbeat.start(20_000);

      // ── Realtime presence / connection monitoring ─────────────
      channel.subscribe((status) => {
        if (channelRef.current !== channel) {
          return;
        }

        // Socket truth enters the connection-quality derivation
        // here (PR #22) — SUBSCRIBED is the only healthy state;
        // CHANNEL_ERROR / TIMED_OUT / CLOSED all read as not live.
        channelSubscribedRef.current = status === 'SUBSCRIBED';
        if (status === 'SUBSCRIBED') {
          lastSyncSuccessAtRef.current = Date.now();
        }
        deriveConnectionQuality();

        if (status === 'SUBSCRIBED') {
          reconcileSession().catch(console.warn);
          announceProStatus(channel);
          // PR #40: deliver vibes/messages queued while offline.
          flushQueuedBroadcasts(channel);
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
    [notify, openDestinationModal, interruptionEvent, unknownActorOpts, driveEndedActorOpts]
  );

  useEffect(() => {
    setupChannelRef.current = setupChannel;
  }, [setupChannel]);

  // PR #43: bind RevenueCat appUserID to the Supabase user id (so
  // the backend webhook can map purchases to the host), and drop
  // any partner Pro grant when the drive ends.
  useEffect(() => {
    if (state.user?.id) void identifyPurchasesUser(state.user.id);
  }, [state.user?.id]);

  useEffect(() => {
    if (!state.session) {
      lastProAnnounceRef.current = 0;
      clearPartnerProGrant();
    }
  }, [state.session]);

  // Partner grant is capped at 48h; re-announce every 12h (and whenever the
  // host's own entitlement changes mid-drive) so the partner stays unlocked.
  useEffect(() => {
    if (!state.session?.id) return;
    // R3-1: verify partner grant server-side on drive start and on
    // the same 12h cadence as the re-announce (grant cap is 48h).
    verifyPartnerProGrant(state.session.id, { force: true });
    const sendOwnPro = () => {
      const ch = channelRef.current;
      if (!ch || !userRef.current?.id) return;
      void getProEntitlement()
        .then((ent) => {
          if (!ent.isPro || !userRef.current?.id) return;
          const capMs = Date.now() + 48 * 60 * 60 * 1000;
          lastProAnnounceRef.current = Date.now();
          return ch.send({
            type: 'broadcast',
            event: 'pro_status',
            payload: {
              sourceUserId: userRef.current.id,
              expiresAtMs: Math.min(ent.expiresAtMs ?? capMs, capMs),
            },
          });
        })
        .catch(() => {});
    };
    const timer = setInterval(() => {
      sendOwnPro();
      if (activeSessionIdRef.current) {
        verifyPartnerProGrant(activeSessionIdRef.current, { force: true });
      }
    }, 12 * 60 * 60 * 1000);
    const unsubPro = subscribeProChanges(sendOwnPro);
    return () => {
      clearInterval(timer);
      unsubPro();
    };
  }, [state.session?.id]);

  // Keep the clock offset fresh for the whole session (offsets drift as
  // network conditions change; start/tick math is only as good as this).
  useEffect(() => {
    const sessionId = state.session?.id;
    if (!sessionId) return;
    // 90s while a track is loaded, 240s otherwise (still inside the
    // 5-minute clockOffsetUsable bound, so a start never blocks).
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    const schedule = () => {
      timer = setTimeout(() => {
        if (cancelled) return;
        void syncServerClock(sessionId);
        schedule();
      }, clockRefreshIntervalMs(Boolean(musicRef.current.currentSong)));
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [state.session?.id, syncServerClock]);

  // ── Reactive location-tracking lifecycle ────────────────────────
  // Tracking follows STATE, not reconcileSession's timing. The old
  // arrangement started the watcher from exactly one call site —
  // reconcileSession, only when it happened to observe
  // partnerId && status==='active'. A creator sits in 'waiting' when
  // reconcile first runs, and if the partner-join wake-up event was
  // missed (sessions missing from the realtime publication meant the
  // postgres_changes UPDATE never fired), reconcile never re-ran and
  // tracking NEVER started — the creator broadcast nothing for the
  // whole drive while their own one-shot marker hid the failure.
  // Here, ANY path that lands the partner in state (join broadcast,
  // heartbeat convergence, recovery) starts tracking within that same
  // state change, and session clear stops it. locationService is
  // idempotent per session+user and trackingSessionRef marks the
  // session already started, so this and reconcile's call can never
  // double-start the watcher.
  //
  // Own location is NOT partner-gated (device test 2026-12-27): a
  // creator waiting solo can set a destination and start
  // navigation, and the puck/camera/remaining/off-route all froze
  // on the one-shot mount fix because the watcher only started
  // once a partner existed. The watcher now starts with the
  // session in LOCAL-ONLY mode (callback only — no broadcast, no
  // durable write, no background service, zero network) and
  // upgrades to sharing the moment a partner lands in state.
  const hasOtherMembers = state.participants.some(
    (r) => r.userId !== state.user?.id
  );
  useEffect(() => {
    const session = state.session;
    const userId = state.user?.id;
    const partnerId = state.partner?.id;
    const inDrive =
      !!session &&
      !!userId &&
      (session.status === 'active' || session.status === 'waiting');
    // Sharing starts when ANY other member is present (group
    // drives); solo-waiting stays local-only, zero network.
    const sharing = !!partnerId || hasOtherMembers;

    if (inDrive && session && userId) {
      const needsStart =
        trackingSessionRef.current !== session.id ||
        trackingSharingRef.current !== sharing;
      // Sharing needs the channel; local-only does not. If the
      // channel is not up yet, stay local and let the activeChannel
      // dependency re-run this effect to upgrade.
      if (needsStart && (!sharing || channelRef.current)) {
        trackingSessionRef.current = session.id;
        trackingSharingRef.current = sharing;
        locationService.startLocationTracking(
          session.id,
          userId,
          channelRef.current,
          handleMyLocationUpdate,
          false,
          sharing
        );
      }
    }

    if (!session && trackingSessionRef.current) {
      trackingSessionRef.current = null;
      trackingSharingRef.current = false;
      lastProximityRef.current = null;
      myProximitySmootherRef.current?.reset();
      partnerProximitySmootherRef.current?.reset();
      lastPartnerFixAtRef.current = 0;
      fixGatesRef.current.clear();
      fixReceivedAtRef.current.clear();
      lastAnyMemberFixAtRef.current = 0;
      vibeThrottleBySenderRef.current.clear();
      // Freshness/quality bookkeeping resets with the drive, so a
      // stale "Last seen" or a dead-zone 'offline' can never leak
      // into the next session. (CLEAR_SESSION also resets the state
      // fields; these refs are the derivation's memory.)
      dispatch({ type: 'SET_PARTNER_LAST_FIX_AT', payload: null });
      channelSubscribedRef.current = false;
      heartbeatFailuresRef.current = 0;
      lastSyncSuccessAtRef.current = 0;
      connectionQualityRef.current = 'live';
      gpsWeakSinceRef.current = null;
      gpsWeakRef.current = false;
      clearReceiverWatchdog();
      clearQueuedBroadcasts();
      if (rateNudgedRef.current) {
        audioService.setRate(1);
        rateNudgedRef.current = false;
      }
      clockEstimatorRef.current = new ClockOffsetEstimator();
      clockJitterMsRef.current = 0;
      void locationService.stopLocationTracking();
    }
  }, [
    state.session,
    state.partner?.id,
    state.user?.id,
    hasOtherMembers,
    activeChannel,
    handleMyLocationUpdate,
  ]);

  // ── Foreground sync recovery (PR-2) ───────────────────────────
  // Minimising killed partner + all sync and never recovered: a
  // half-open socket still reports 'joined', so the old recovery
  // declared it healthy and did nothing. Now EVERY foreground
  // return with a live session resyncs — reconcile server truth,
  // kick heartbeat immediately, flush queued broadcasts, re-seed
  // partner fix via persisted poll — and probes the socket with a
  // timed broadcast; probe failure or a terminal channel state
  // rebuilds the channel. Deduped 5s against shade/dialog flaps.
  // Cost per return: 1 heartbeat + 1 reconcile + 1 probe + 1
  // partner-row SELECT + 1 own-fix broadcast/upsert, bounded.
  // The direct partner-row re-seed below is what bounds "viewer
  // minimised for hours returns to a live partner" to one round
  // trip (<5s on any working link) instead of the heartbeat ->
  // poll chain; reconcile/heartbeat then converge everything else.
  useEffect(() => {
    const rebuild = (sessionId: string, userId: string) => {
      const channel = channelRef.current;
      if (channel) {
        supabase.removeChannel(channel);
        channelRef.current = null;
        setActiveChannel(null);
      }
      channelSubscribedRef.current = false;
      setupChannelRef.current?.(sessionId, userId);
    };
    const subscription = RNAppState.addEventListener('change', (nextState) => {
      if (nextState === 'background') {
        backgroundedAtRef.current = Date.now();
        return;
      }
      if (nextState !== 'active') return;
      const sessionId = activeSessionIdRef.current;
      const userId = userRef.current?.id;
      if (!sessionId || !userId) return;
      const channel = channelRef.current as
        | (RealtimeChannel & { state?: string })
        | null;
      const action = foregroundResyncDecision({
        nowMs: Date.now(),
        lastResyncAtMs: lastForegroundResyncAtRef.current,
        hasSession: true,
        channelState: channel?.state,
        hasChannel: !!channel,
      });
      if (action === 'skip') return;
      lastForegroundResyncAtRef.current = Date.now();
      backgroundedAtRef.current = null;
      // Fast partner re-seed from the durable row (written ≤15s
      // ago by a live partner, however long WE were minimised) +
      // own-fix refresh / background-task re-ensure. Runs on both
      // the resync and rebuild paths; never rewinds the watermark.
      locationService.refreshLocationSharingOnForeground();
      const seedPartnerId = partnerRef.current?.id;
      const seedMemberIds = otherParticipants(
        participantsRef.current,
        userId
      ).map((r) => r.userId);
      if (seedPartnerId || seedMemberIds.length > 0) {
        supabase
          .from('session_locations')
          .select('user_id, latitude, longitude, updated_at')
          .eq('session_id', sessionId)
          .in(
            'user_id',
            seedMemberIds.length > 0
              ? seedMemberIds
              : [seedPartnerId as string]
          )
          .then(({ data }) => {
            if (activeSessionIdRef.current !== sessionId) return;
            if (!Array.isArray(data)) return;
            for (const row of data) {
              if (
                typeof row.latitude !== 'number' ||
                typeof row.longitude !== 'number'
              ) {
                continue;
              }
              const rowTs = row.updated_at
                ? Date.parse(row.updated_at)
                : NaN;
              const fixAt = admitFix(
                fixGatesRef.current,
                String(row.user_id),
                rowTs,
                Date.now(),
                false
              );
              if (fixAt === null) continue;
              if (row.user_id === seedPartnerId) {
                if (fixAt <= lastPartnerFixAtRef.current) continue;
                advancePartnerFixWatermark(fixAt);
                applyPartnerFix(row.latitude, row.longitude, { fixAt });
                schedulePartnerDisconnectCheck(fixAt);
              } else if (typeof row.user_id === 'string') {
                applyMemberFix(row.user_id, row.latitude, row.longitude, {
                  fixAt,
                });
              }
            }
          })
          .then(undefined, () => {
            // Best-effort: heartbeat poll + reconcile remain.
          });
      }
      if (action === 'rebuild' || !channel) {
        rebuild(sessionId, userId);
        return;
      }
      // Honest UI while resyncing: never claim live on a socket we
      // have not verified since backgrounding.
      if (connectionQualityRef.current === 'live') {
        connectionQualityRef.current = 'weak';
        dispatch({ type: 'SET_CONNECTION_QUALITY', payload: 'weak' });
      }
      // Partner re-seed: force the heartbeat's persisted-location
      // poll (S1 gate would skip it on a stale receipt stamp).
      fixReceivedAtRef.current.clear();
      const control = heartbeatControlRef.current;
      if (control && control.sessionId === sessionId) {
        // Immediate heartbeat on every return: timers freeze in the
        // background. A request frozen for >45s is replaced by a
        // fresh one (heartbeatLoop watchdog), not waited for.
        control.kick();
      }
      if (reconcileRef.current?.sessionId === sessionId) {
        reconcileRef.current.run().catch(console.warn);
      }
      flushQueuedBroadcasts(channel);
      // Zombie probe: a send that does not resolve 'ok' inside the
      // budget means the socket is half-open — rebuild once. An
      // old-build partner simply never acks; send resolution is
      // the rebuild criterion, ack only refreshes liveness.
      const probeChannel = channel;
      Promise.race([
        probeChannel.send({
          type: 'broadcast',
          event: 'sync_probe',
          payload: { sourceUserId: userId },
        }),
        new Promise<string>((resolve) =>
          setTimeout(() => resolve('cap'), CHANNEL_PROBE_TIMEOUT_MS)
        ),
      ])
        .then((result) => {
          if (channelRef.current !== probeChannel) return;
          if (result === 'ok') {
            channelSubscribedRef.current = true;
            lastSyncSuccessAtRef.current = Date.now();
            deriveConnectionQuality();
            flushQueuedBroadcasts(probeChannel);
          } else if (activeSessionIdRef.current === sessionId) {
            rebuild(sessionId, userId);
          }
        })
        .catch(() => {
          if (channelRef.current === probeChannel && activeSessionIdRef.current === sessionId) {
            rebuild(sessionId, userId);
          }
        });
    });
    return () => subscription.remove();
  }, [
    deriveConnectionQuality,
    advancePartnerFixWatermark,
    applyPartnerFix,
    schedulePartnerDisconnectCheck,
  ]);

  // Episode-check timer (partner-quiet / sync-lost) for the whole
  // drive, foreground and background alike — policy suppresses
  // foreground notices, and a foreground episode still alerts if
  // the user backgrounds inside it. Local timer, zero network.
  const interruptionSessionId = state.session?.id ?? null;
  useEffect(() => {
    if (!interruptionSessionId) return;
    const timer = setInterval(checkInterruptionEpisodes, 5_000);
    return () => clearInterval(timer);
  }, [interruptionSessionId, checkInterruptionEpisodes]);

  // Joined/left notices from roster diffs (Phase 3C). Membership
  // truth converges through reconcile/heartbeat/postgres_changes/
  // broadcasts into state.participants; diffing that one roster
  // covers every path (a missed partner_joined broadcast still
  // notifies when the heartbeat lands the member) with no extra
  // network. The first roster seen for a session is the baseline —
  // recovery into a full group never spams "joined" for people who
  // were already there — and foreground diffs update the baseline
  // silently (policy suppresses; in-app roster UI owns foreground).
  // Occurrence counts in the dedupe key let a leave→rejoin notify
  // again while multi-path convergence of one change cannot.
  const rosterNoticeBaselineRef = useRef<{
    sessionId: string;
    signature: string;
    others: Map<string, string>;
  } | null>(null);
  const rosterNoticeOccurrencesRef = useRef(new Map<string, number>());
  const rosterSessionId = state.session?.id ?? null;
  const rosterParticipants = state.participants;
  const rosterMyId = state.user?.id ?? null;
  useEffect(() => {
    if (!rosterSessionId) {
      rosterNoticeBaselineRef.current = null;
      return;
    }
    // Without my id I cannot tell myself from a member; wait —
    // baselining now would read my own id arriving as a "left".
    if (!rosterMyId) return;
    const others = new Map<string, string>();
    for (const r of rosterParticipants) {
      if (r.userId !== rosterMyId) others.set(r.userId, r.displayName);
    }
    const signature = Array.from(others.keys()).join(',');
    const baseline = rosterNoticeBaselineRef.current;
    if (!baseline || baseline.sessionId !== rosterSessionId) {
      rosterNoticeBaselineRef.current = {
        sessionId: rosterSessionId,
        signature,
        others,
      };
      return;
    }
    if (baseline.signature === signature) {
      // Membership unchanged (fix streams land here constantly):
      // keep names fresh for a later left notice, notify nothing.
      baseline.others = others;
      return;
    }
    const nextOccurrence = (kind: string, userId: string): number => {
      const key = `${kind}:${rosterSessionId}:${userId}`;
      const next = (rosterNoticeOccurrencesRef.current.get(key) ?? 0) + 1;
      rosterNoticeOccurrencesRef.current.set(key, next);
      return next;
    };
    for (const [userId, displayName] of others) {
      if (baseline.others.has(userId)) continue;
      interruptionEvent(
        'participant_joined',
        null,
        `joined:${rosterSessionId}:${userId}:${nextOccurrence('joined', userId)}`,
        { actorId: userId, actorName: displayName }
      );
    }
    for (const [userId, displayName] of baseline.others) {
      if (others.has(userId)) continue;
      interruptionEvent(
        'participant_left',
        null,
        `left:${rosterSessionId}:${userId}:${nextOccurrence('left', userId)}`,
        { actorId: userId, actorName: displayName }
      );
    }
    rosterNoticeBaselineRef.current = {
      sessionId: rosterSessionId,
      signature,
      others,
    };
  }, [rosterSessionId, rosterParticipants, rosterMyId, interruptionEvent]);

  // Music-stopped alert: playing -> stopped while backgrounded,
  // still stopped after an 8s grace (track-end / next-track and
  // migration restarts resolve inside it), and not the user's own
  // shade pause. Partner pauses count — that IS the interruption.
  const prevMusicPlayingRef = useRef(false);
  const musicStoppedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const wasPlaying = prevMusicPlayingRef.current;
    const isPlaying = state.music.isPlaying;
    prevMusicPlayingRef.current = isPlaying;
    if (isPlaying) {
      if (musicStoppedTimerRef.current) {
        clearTimeout(musicStoppedTimerRef.current);
        musicStoppedTimerRef.current = null;
      }
      return;
    }
    if (!wasPlaying || !state.session || !state.music.currentSong) return;
    if (RNAppState.currentState !== 'background') return;
    if (Date.now() - lastDriveTransportActionAtMs() < 10_000) return;
    const song = state.music.currentSong;
    if (musicStoppedTimerRef.current) clearTimeout(musicStoppedTimerRef.current);
    musicStoppedTimerRef.current = setTimeout(() => {
      musicStoppedTimerRef.current = null;
      const m = musicRef.current;
      if (m.isPlaying || m.currentSong?.id !== song.id) return;
      if (!activeSessionIdRef.current) return;
      if (Date.now() - lastDriveTransportActionAtMs() < 10_000) return;
      interruptionEvent(
        'music_stopped',
        song.title ? `"${song.title}"` : null,
        `music-stopped:${song.id}:${Math.floor(Date.now() / 60000)}`
      );
    }, 8_000);
  }, [state.music.isPlaying, state.music.currentSong, state.session, interruptionEvent]);
  useEffect(
    () => () => {
      if (musicStoppedTimerRef.current) clearTimeout(musicStoppedTimerRef.current);
    },
    []
  );

  // ── Background-safe music routing (PR #23) ───────────────────────
  // When the app backgrounds with a song playing through the YouTube
  // WebView, aggressive OEMs freeze the WebView's renderer process
  // and the music dies (2026-12-09 audit — nothing in our code or in
  // react-native-webview pauses it; the renderer simply has no
  // foreground-service protection). The two paths that survive are
  // native Audius and true Spotify Connect, so a backgrounding
  // migrates the playing instance onto one of them. The user's pick
  // (currentSong) never changes — only the playing instance moves,
  // tracked by music.pathOverride.

  // Solo migration: purely local. Candidates are resolved BEFORE
  // anything is prepared — resolution is network reads only, so a
  // song with no safe copy leaves the fragile player untouched.
  // Phase 3A: this is now the FIRST move for every device, group
  // or paired. The old paired migration re-invited the whole group
  // on every backgrounding (at 5 devices: four auto-accepts, four
  // safe-copy resolves and a group restart because ONE phone went
  // in a pocket). A local safe copy keeps this device — authority
  // or receiver — in the same event, following/issuing the same
  // ticks; nobody else is disturbed. Elapsed prepare time is
  // added to the start position so the copy rejoins where the
  // group is now, not where it was when the position was captured.
  const migrateSoloToSafePath = useCallback(
    async (song: Song, positionMs: number, capturedAtMs?: number): Promise<boolean> => {
      const stopEpoch = audioService.getStopEpoch();
      const candidates = await resolveBackgroundSafeCandidates(song);
      for (const candidate of candidates) {
        if (musicRef.current.currentSong?.id !== song.id) return false;
        // Paused while looking: there is nothing left to move.
        if (audioService.getStopEpoch() !== stopEpoch) return true;
        const prepared = await audioService.prepareTrack(candidate.track, undefined, 10000);
        if (audioService.getStopEpoch() !== stopEpoch) return true;
        if (!prepared) continue;
        const elapsedMs = capturedAtMs ? Math.max(0, Date.now() - capturedAtMs) : 0;
        const started = await audioService.playPreparedAudio(
          song.id,
          positionMs + elapsedMs
        );
        if (audioService.getStopEpoch() !== stopEpoch) return true;
        if (!started) continue;
        dispatch({
          type: 'SET_PATH_OVERRIDE',
          payload: { songId: song.id, path: candidate.path, label: candidate.label },
        });
        dispatch({ type: 'SET_PLAYING', payload: true });
        playbackStartedAtRef.current = Date.now();
        return true;
      }
      return false;
    },
    []
  );

  const runBackgroundMigration = useCallback(
    async (backgroundedAt: number): Promise<void> => {
      if (RNAppState.currentState === 'active') return;
      const music = musicRef.current;
      const song = music.currentSong;
      if (!song || !music.isPlaying) return;

      const lastAttempt = migrationAttemptRef.current;
      if (
        lastAttempt &&
        lastAttempt.songId === song.id &&
        lastAttempt.backgroundedAt === backgroundedAt
      ) {
        return;
      }
      migrationAttemptRef.current = { songId: song.id, backgroundedAt };

      const active = audioService.getActiveTrack();
      if (!active || active.songId !== song.id) return;
      if (getEffectivePlaybackPath() !== 'youtube-webview') return;
      if (music.pathOverride?.songId === song.id) return;

      const capturedAtMs = Date.now();
      const positionMs = await audioService.getPosition().catch(() => 0);
      if (musicRef.current.currentSong?.id !== song.id) return;

      // Targeted migration (Phase 3A): local safe copy first,
      // whoever holds the lease. Authority keeps ticking from the
      // safe copy; a receiver keeps following the authority.
      const migrated = await migrateSoloToSafePath(song, positionMs, capturedAtMs);
      if (migrated) return;

      // No safe copy on this device. Only the authority's death
      // hurts the group: hand the lease to the deterministic
      // successor instead of re-inviting everyone. A receiver with
      // no safe copy simply risks its own playback; the group
      // plays on and ticks resync it if it survives.
      const channel = channelRef.current;
      const user = userRef.current;
      const eventId = musicRef.current.activeEventId;
      if (
        channel &&
        user &&
        eventId &&
        musicRef.current.tickAuthorityUserId === user.id
      ) {
        const successorId = handoverSuccessor(
          participantsRef.current,
          user.id,
          Date.now()
        );
        if (successorId) {
          channel
            .send({
              type: 'broadcast',
              event: 'music_authority_handover',
              payload: {
                eventId,
                songId: song.id,
                fromUserId: user.id,
                toUserId: successorId,
                serverTimestamp: Date.now() + clockOffsetMsRef.current,
              },
            })
            .catch(() => {});
          dispatch({ type: 'SET_TICK_AUTHORITY', payload: successorId });
          lastAuthorityTickAtRef.current = Date.now();
        }
      }
      pendingSafePathNoticeRef.current = song.id;
    },
    [migrateSoloToSafePath]
  );

  useEffect(() => {
    const subscription = RNAppState.addEventListener('change', (nextState) => {
      if (nextState === 'background') {
        const backgroundedAt = Date.now();
        if (migrationDebounceRef.current) {
          clearTimeout(migrationDebounceRef.current);
        }
        // 2s debounce: transient backgroundings — permission dialogs,
        // the battery-exemption intent, a quick peek at another app —
        // must not churn the player. Only a real stay in the
        // background migrates, and only if we're still there when
        // the timer fires (runBackgroundMigration re-reads live
        // state, and 'active' below cancels the timer outright).
        migrationDebounceRef.current = setTimeout(() => {
          migrationDebounceRef.current = null;
          void runBackgroundMigration(backgroundedAt);
        }, 2000);
      } else if (nextState === 'active') {
        if (migrationDebounceRef.current) {
          clearTimeout(migrationDebounceRef.current);
          migrationDebounceRef.current = null;
        }
        // NO switch-back: returning to the foreground never migrates
        // back to the WebView path mid-track. The safe copy plays to
        // the end of the track; the next user selection routes
        // normally again. The only foreground work is the deferred
        // no-safe-path notice.
        const noticeSongId = pendingSafePathNoticeRef.current;
        if (noticeSongId) {
          pendingSafePathNoticeRef.current = null;
          if (musicRef.current.currentSong?.id === noticeSongId) {
            notify({
              id: `music-no-safe-path-${noticeSongId}`,
              type: 'music',
              priority: 'normal',
              title: 'No Background-Safe Version',
              message:
                'This track has no background-safe version — it may stop when the app is minimised.',
              duration: 5000,
            });
          }
        }
      }
    });
    return () => {
      subscription.remove();
      if (migrationDebounceRef.current) {
        clearTimeout(migrationDebounceRef.current);
        migrationDebounceRef.current = null;
      }
    };
  }, [runBackgroundMigration, notify]);

  // ── Lease election (Phase 3A) ─────────────────────────────────
  // Authority silent >5s while playing (dead phone, killed app,
  // left without a broadcast): the deterministic successor claims
  // the lease, broadcasts the claim, and persists the snapshot so
  // reconnects install the new holder. Rank-staggered so a dead
  // successor does not block the next member. Local 1s check, no
  // network until a claim actually fires.
  const electionSessionId = state.session?.id ?? null;
  useEffect(() => {
    if (!electionSessionId) return;
    const timer = setInterval(() => {
      const music = musicRef.current;
      const me = userRef.current?.id;
      const authority = music.tickAuthorityUserId;
      if (!me || !authority || authority === me) return;
      if (!music.isPlaying || !music.currentSong || !music.activeEventId) return;
      const silenceMs =
        Date.now() -
        (lastAuthorityTickAtRef.current || playbackStartedAtRef.current || Date.now());
      const claimant = electionClaimant(
        participantsRef.current.map((r) => r.userId),
        authority,
        silenceMs,
        electionSilenceMs(
          authorityCadenceRef.current?.userId === authority
            ? authorityCadenceRef.current.everyMs
            : undefined
        )
      );
      if (claimant !== me) return;
      const channel = channelRef.current;
      if (!channel) return;
      const { activeEventId: eventId, currentSong: song } = music;
      dispatch({ type: 'SET_TICK_AUTHORITY', payload: me });
      lastAuthorityTickAtRef.current = Date.now();
      lastReceivedTickSeqRef.current = 0;
      localTickSequenceRef.current = 0;
      heldLeaseRef.current = {
        eventId,
        previousAuthorityUserId: authority,
        lastSentAtMs: Date.now(),
      };
      channel
        .send({
          type: 'broadcast',
          event: 'music_lease_claim',
          payload: {
            eventId,
            songId: song.id,
            authorityUserId: me,
            previousAuthorityUserId: authority,
            serverTimestamp: Date.now() + clockOffsetMsRef.current,
          },
        })
        .catch(() => {});
      void audioService
        .getPosition()
        .catch(() => music.positionMs)
        .then((positionMs) =>
          persistAuthoritativeMusicState(electionSessionId, {
            eventId,
            eventSeq: musicEventSeqRef.current,
            songId: song.id,
            songMetadata: song,
            playbackAuthorityUserId: me,
            requestingUserId: me,
            positionMs,
            isPlaying: true,
          })
        );
      logMusicSync('music_lease_claimed_election', { eventId });
    }, 1000);
    return () => clearInterval(timer);
  }, [electionSessionId, persistAuthoritativeMusicState, logMusicSync]);

  // ── Timers while minimised ────────────────────────────────────
  const songPaused = !!state.music.currentSong && !state.music.isPlaying;
  const [restingPause, setRestingPause] = useState(false);
  useEffect(() => {
    setRestingPause(false);
    if (!songPaused) return;
    const timer = setTimeout(() => setRestingPause(true), PAUSED_HOLD_MS);
    return () => clearTimeout(timer);
  }, [songPaused, state.music.eventSeq]);
  const keepTimers = needsBackgroundTimers({
    inDrive: !!electionSessionId,
    hasSong: !!state.music.currentSong,
    playing: state.music.isPlaying,
    waiting: !!state.music.pendingInvite || state.music.syncStatus === 'syncing',
    pausedForMs: restingPause ? PAUSED_HOLD_MS : 0,
  });
  useEffect(() => {
    if (!keepTimers) return;
    const apply = () => holdBackgroundTimers(RNAppState.currentState !== 'active');
    apply();
    const subscription = RNAppState.addEventListener('change', apply);
    return () => {
      subscription.remove();
      holdBackgroundTimers(false);
    };
  }, [keepTimers]);

  // ── Save what this phone leads ────────────────────────────────
  // The partner's phone saves what it receives. A song that began
  // without an answer, or while driving alone, is saved here. The
  // saver skips whatever is saved already.
  const ownMusicSettled =
    !!state.music.currentSong &&
    !!state.music.activeEventId &&
    state.music.syncStatus !== 'syncing' &&
    (state.music.tickAuthorityUserId ?? state.user?.id) === state.user?.id;
  useEffect(() => {
    if (!electionSessionId || !ownMusicSettled) return;
    const soloSaveTimer = setTimeout(() => {
      void (async () => {
        const positionMs = await audioService.getPosition().catch(() => musicRef.current.positionMs);
        const music = musicRef.current;
        const me = userRef.current?.id;
        if (!me || !music.currentSong || !music.activeEventId) return;
        await persistAuthoritativeMusicState(electionSessionId, {
          eventId: music.activeEventId,
          eventSeq: musicEventSeqRef.current,
          songId: music.currentSong.id,
          songMetadata: music.currentSong,
          playbackAuthorityUserId: me,
          requestingUserId: me,
          positionMs,
          isPlaying: music.isPlaying,
        });
      })();
    }, 1500);
    return () => clearTimeout(soloSaveTimer);
  }, [
    electionSessionId,
    ownMusicSettled,
    state.music.eventSeq,
    state.music.activeEventId,
    state.music.isPlaying,
    persistAuthoritativeMusicState,
  ]);

  // ── Authoritative Sync Playback Tick (every 1s ONLY when local user is authority) ─
  useEffect(() => {
    if (
      !state.music.isPlaying ||
      !state.music.currentSong ||
      state.music.tickAuthorityUserId !== state.user?.id
    ) {
      if (
        (!state.music.isPlaying ||
          state.music.tickAuthorityUserId === state.user?.id) &&
        rateNudgedRef.current
      ) {
        audioService.setRate(1);
        rateNudgedRef.current = false;
      }
      return;
    }
    if (rateNudgedRef.current) {
      audioService.setRate(1);
      rateNudgedRef.current = false;
    }

    let cancelled = false;
    const stallGuard = new AuthorityStallGuard();
    const sendTick = async () => {
      const ch = channelRef.current;
      const song = musicRef.current.currentSong;
      const authorityId = musicRef.current.tickAuthorityUserId;
      const eventId = musicRef.current.activeEventId;
      if (cancelled || !ch || !song || !eventId || authorityId !== userRef.current?.id) return;

      localTickSequenceRef.current += 1;
      const readStartedAtMs = Date.now();
      const positionMs = await audioService.getPosition();
      if (cancelled) return;
      // Stamp the position at the midpoint of its read, not after
      // it: stamping at send time made the authority position lag
      // reality by the read latency on every tick, so the receiver
      // targeted a position the authority had already passed.
      const positionServerTs =
        Math.round((readStartedAtMs + Date.now()) / 2) + clockOffsetMsRef.current;
      // Alone, a stall simply continues where it stopped.
      if (presentReceiverIds(participantsRef.current, authorityId, Date.now()).length > 0) {
        const decision = stallGuard.read({
          running: audioService.isRunning(),
          positionMs,
          nowMs: Date.now(),
          key: `${eventId}:${musicRef.current.eventSeq}`,
        });
        if (decision.kind === 'catch-up') {
          await audioService.seekAudio(decision.positionMs + seekLeadMs('audius'));
          dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: decision.positionMs } });
        }
        if (decision.kind !== 'send') return;
      }
      ch.send({
        type: 'broadcast',
        event: 'music_tick',
        payload: {
          songId: song.id,
          authorityUserId: authorityId,
          positionMs,
          eventId,
          revision: musicRevisionRef.current,
          eventSeq: musicRevisionRef.current,
          tickSequence: localTickSequenceRef.current,
          serverTimestamp: positionServerTs,
          intervalMs: tickIntervalMs(connectionQualityRef.current),
        },
      }).catch(() => {});
    };

    // Immediate first tick (a fresh start/resume shouldn't wait a full
    // interval for its first correction), then dynamically reschedule using
    // tickIntervalMs(connectionQualityRef.current) so cadence adapts as
    // connection quality shifts between 'live' and 'weak'.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tickEffectStartedAtMs = Date.now();
    // Settling cadence: 500ms ticks for the first SETTLING_WINDOW_MS
    // on a live link so start-latency residue is corrected within a
    // second or two. Weak links keep their slower cadence.
    const scheduleNextTick = () => {
      if (cancelled) return;
      const settlingTick =
        connectionQualityRef.current === 'live' &&
        Date.now() - tickEffectStartedAtMs < SETTLING_WINDOW_MS;
      timer = setTimeout(() => {
        void sendTick().finally(() => {
          scheduleNextTick();
        });
      }, settlingTick ? 500 : tickIntervalMs(connectionQualityRef.current));
    };
    void sendTick().finally(() => {
      scheduleNextTick();
    });

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [
    state.music.isPlaying,
    state.music.currentSong?.id,
    state.music.tickAuthorityUserId,
    state.user?.id,
  ]);

  // ── Cleanup Channel and Timers on Provider Unmount ────────────
  useEffect(() => {
    return () => {
      // Unmount must stop location sharing too (audit F3): the
      // background task otherwise keeps writing GPS with no UI and
      // no session state to ever stop it. The task's own fail-closed
      // session check is the backstop; this is the clean path.
      clearReceiverWatchdog();
      clearQueuedBroadcasts();
      appSelectorStore.setState(initialState);
      void locationService.stopLocationTracking();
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

  // ── Active Session Recovery Engine ────────────────────────────
  const runSessionRecovery = useCallback(
    async (currentUserId: string) => {
      // Tracks whether the server's session state has already been
      // restored into React state. The catch at the bottom uses it to
      // tell a genuine network failure (fetch never answered — the
      // ONLY case that may block the app with a connection error) from
      // a local failure after a successful restore, which must not.
      let restored = false;
      const retire = (sessionId: string) =>
        retireStoredDrive(sessionId, {
          liveSessionId: () => activeSessionIdRef.current,
          stopSharing: () => locationService.stopLocationTracking(),
          clearStored: clearActiveSession,
        });
      try {
        const stored = await getActiveSession();
        // An End Drive whose PATCH never landed (app killed right after
        // the tap): re-send it, and never resurrect that drive.
        const pendingEnd = await getPendingEnd();
        if (pendingEnd) void sendSessionEnd(pendingEnd.sessionId);
        // Same for a group-drive leave whose POST never landed:
        // re-send it and never resurrect a drive the user left.
        const pendingLeave = await getPendingLeave();
        if (pendingLeave) void sendSessionLeave(pendingLeave.sessionId);
        if (!stored) {
          dispatch({ type: 'SESSION_RECOVERY_COMPLETE', payload: { recovered: false } });
          return;
        }
        if (pendingEnd && pendingEnd.sessionId === stored.sessionId) {
          console.log('[SessionRecovery] Drive was ended locally before shutdown. Not restoring.');
          await retire(stored.sessionId);
          dispatch({ type: 'SESSION_RECOVERY_COMPLETE', payload: { recovered: false } });
          return;
        }
        if (pendingLeave && pendingLeave.sessionId === stored.sessionId) {
          console.log('[SessionRecovery] Drive was left locally before shutdown. Not restoring.');
          await retire(stored.sessionId);
          dispatch({ type: 'SESSION_RECOVERY_COMPLETE', payload: { recovered: false } });
          return;
        }

        // Security check: verify authenticated user matches stored participant identity
        if (stored.userId !== currentUserId) {
          console.warn('[SessionRecovery] User mismatch. Stored:', stored.userId, 'Current:', currentUserId);
          await retire(stored.sessionId);
          dispatch({ type: 'SESSION_RECOVERY_COMPLETE', payload: { recovered: false } });
          return;
        }

        // A stored session for THIS user exists, so there is a live
        // drive to restore. Flag it BEFORE the backend round-trip so
        // the navigator's restore gate can hold first paint on the
        // reconnecting screen for exactly this window — instead of
        // painting Home and jumping into the drive when the fetch
        // lands (the resume flash). No stored session → this never
        // dispatches → no gate, no added delay.
        dispatch({ type: 'SESSION_RECOVERY_TARGET_LIVE' });

        // Query backend for authoritative state. A throw from THIS
        // call is a genuine network failure; it is classified here, at
        // the call site, so nothing downstream (realtime setup, state
        // restore) can be misread as one.
        let res: Awaited<ReturnType<typeof authFetch>>;
        try {
          res = await authFetch(`/api/sessions/${stored.sessionId}`);
        } catch (fetchErr) {
          console.warn('[SessionRecovery] Network error during recovery:', fetchErr);
          // Do NOT destroy stored session on network error
          dispatch({
            type: 'SESSION_RECOVERY_ERROR',
            payload: 'Network connection error while recovering active drive.',
          });
          return;
        }
        // A slow answer: the user may have started or joined another
        // drive from Home meanwhile. That one stays.
        const movedOn = () =>
          !!activeSessionIdRef.current && activeSessionIdRef.current !== stored.sessionId;
        if (movedOn()) {
          dispatch({ type: 'SESSION_RECOVERY_COMPLETE', payload: { recovered: true } });
          return;
        }
        if (!res.ok) {
          // If session expired, deleted, or access denied -> purge storage and proceed to Home
          if (res.status === 403 || res.status === 404 || res.status === 410) {
            console.log(`[SessionRecovery] Session returned ${res.status}. Purging active session.`);
            await retire(stored.sessionId);
            dispatch({ type: 'SESSION_RECOVERY_COMPLETE', payload: { recovered: false } });
            return;
          }
          // Server/network error: retain storage and offer retry
          console.warn(`[SessionRecovery] Backend HTTP error ${res.status}. Retaining stored session.`);
          dispatch({
            type: 'SESSION_RECOVERY_ERROR',
            payload: 'Unable to connect to your active drive. Please check your connection.',
          });
          return;
        }

        const serverSession = (await res.json()) as {
          id: string;
          code: string;
          status: 'waiting' | 'active' | 'ended';
          creatorId: string;
          partnerId: string | null;
          creatorName: string;
          partnerName: string | null;
          destinationVersion?: number;
          destinationName?: string | null;
          destinationLat?: number | null;
          destinationLng?: number | null;
          activatedAt?: string | null;
          leaseExpiresAt?: string | null;
          maxExpiresAt?: string | null;
          scheduledEndAt?: string | null;
          checkinId?: string | null;
          terminationReason?: string | null;
          participants?: unknown;
          maxParticipants?: number;
          codeLocked?: boolean;
          joinsLocked?: boolean;
          hostId?: string;
        };

        if (movedOn()) {
          dispatch({ type: 'SESSION_RECOVERY_COMPLETE', payload: { recovered: true } });
          return;
        }

        if (serverSession.status === 'ended') {
          console.log('[SessionRecovery] Session ended on server. Purging active session.');
          await retire(stored.sessionId);
          dispatch({ type: 'SESSION_RECOVERY_COMPLETE', payload: { recovered: false } });
          return;
        }

        const isCreator = serverSession.creatorId === currentUserId;
        const isPartner = serverSession.partnerId === currentUserId;
        // Group drives: members 3-5 are neither creator nor the
        // mirrored partner — roster membership is the check, or
        // their drive would be purged on every cold start.
        const recoveryEntries = normalizeRosterEntries(
          serverSession.participants
        );
        const isRosterMember = recoveryEntries.some(
          (e) => e.userId === currentUserId
        );
        if (!isCreator && !isPartner && !isRosterMember) {
          console.warn('[SessionRecovery] User is not a session participant. Purging storage.');
          await retire(stored.sessionId);
          dispatch({ type: 'SESSION_RECOVERY_COMPLETE', payload: { recovered: false } });
          return;
        }

        // Restore React state immediately
        dispatch({
          type: 'SET_SESSION',
          payload: {
            id: serverSession.id,
            code: serverSession.code,
            status: serverSession.status,
            maxParticipants: serverSession.maxParticipants,
            codeLocked: serverSession.joinsLocked ?? serverSession.codeLocked,
            hostId: serverSession.hostId,
          },
        });
        restored = true;
        const effectiveRecoveryEntries =
          recoveryEntries.length > 0
            ? recoveryEntries
            : legacyRosterEntries({
                creatorId: serverSession.creatorId,
                creatorName: serverSession.creatorName,
                partnerId: serverSession.partnerId,
                partnerName: serverSession.partnerName,
              });
        if (effectiveRecoveryEntries.length > 0) {
          dispatch({
            type: 'SET_PARTICIPANTS',
            payload: {
              entries: effectiveRecoveryEntries,
              maxParticipants: serverSession.maxParticipants,
            },
          });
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

        if (serverSession.destinationName) {
          const destName = serverSession.destinationName;
          if (
            typeof serverSession.destinationLat === 'number' &&
            typeof serverSession.destinationLng === 'number'
          ) {
            // The server now returns the real coordinates — use them directly.
            // Previously recovery dispatched a 0,0 destination and then re-geocoded
            // the name, silently picking the first same-named place (or leaving a
            // broken 0,0 destination if geocoding failed).
            dispatch({
              type: 'SET_MY_DESTINATION',
              payload: {
                destination: {
                  name: destName,
                  lat: serverSession.destinationLat,
                  lng: serverSession.destinationLng,
                },
                serverVersion: serverSession.destinationVersion,
              },
            });
          } else {
            // Legacy sessions saved before coordinates were returned: fall back to
            // geocoding, but never dispatch a placeholder 0,0 destination.
            searchPlaces(destName)
              .then((places) => {
                if (places && places.length > 0) {
                  dispatch({
                    type: 'SET_MY_DESTINATION',
                    payload: {
                      name: destName,
                      lat: places[0].lat,
                      lng: places[0].lng,
                    },
                  });
                }
              })
              .catch((err) => {
                console.warn('[SessionRecovery] Geocoding recovered destination failed:', err);
              });
          }
        }

        const recoveryPartner =
          effectiveRecoveryEntries.find((e) => e.userId !== currentUserId) ??
          null;
        const partnerId = recoveryPartner
          ? recoveryPartner.userId
          : isCreator
            ? serverSession.partnerId
            : serverSession.creatorId;
        const partnerName = recoveryPartner
          ? recoveryPartner.displayName
          : isCreator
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
        }

        // Establish Realtime connection (triggers sync clock and full reconcile)
        setupChannel(serverSession.id, currentUserId);

        dispatch({ type: 'SESSION_RECOVERY_COMPLETE', payload: { recovered: true } });
      } catch (err) {
        // NOT a network error — the fetch stage classifies and handles
        // its own failures above. Anything landing here is a local
        // failure (storage read, realtime setup, state restore). If
        // the session was already restored, recovery has effectively
        // succeeded: complete it and let the heartbeat + channel
        // retry converge the rest, instead of blocking the app behind
        // a "Connection Error" screen for a non-network cause.
        console.warn('[SessionRecovery] Recovery failed after restore stage:', err);
        dispatch({ type: 'SESSION_RECOVERY_COMPLETE', payload: { recovered: restored } });
      }
    },
    [setupChannel]
  );

  const hasAttemptedRecoveryRef = useRef(false);

  // Trigger recovery as soon as Supabase auth is resolved
  useEffect(() => {
    if (state.authReady) {
      if (state.user?.id) {
        if (!hasAttemptedRecoveryRef.current) {
          hasAttemptedRecoveryRef.current = true;
          runSessionRecovery(state.user.id).catch(console.warn);
        }
      } else {
        dispatch({ type: 'SESSION_RECOVERY_COMPLETE', payload: { recovered: false } });
      }
    }
  }, [state.authReady, state.user?.id, runSessionRecovery]);

  const retryInFlightRef = useRef(false);
  const retrySessionRecovery = useCallback(async () => {
    if (retryInFlightRef.current) return; // double tap on Retry
    dispatch({ type: 'CLEAR_RECOVERY_ERROR' });
    if (state.user?.id) {
      retryInFlightRef.current = true;
      try {
        await runSessionRecovery(state.user.id);
      } finally {
        retryInFlightRef.current = false;
      }
    } else {
      dispatch({ type: 'SESSION_RECOVERY_COMPLETE', payload: { recovered: false } });
    }
  }, [state.user?.id, runSessionRecovery]);

  // Storage cleanup when a LIVE session ends. Only the transition
  // counts: "no session in state" is also what a failed restore looks
  // like (offline relaunch), and wiping the stored drive then left
  // Retry with nothing to restore. Recovery clears its own dead ends.
  const hadSessionRef = useRef(false);
  useEffect(() => {
    if (state.session) {
      hadSessionRef.current = true;
    } else if (hadSessionRef.current) {
      hadSessionRef.current = false;
      clearActiveSession().catch(console.warn);
    }
  }, [state.session]);

  // ─── Drive notification (session surface with music controls) ─────
  // The single notification-response listener lives for the provider's
  // whole lifetime; the service routes its Previous / Play-Pause /
  // Next actions to whatever transport handlers the Music tab has
  // registered.
  useEffect(() => {
    ensureDriveNotificationSetup().catch(() => {});
    ensureInterruptionNotificationSetup().catch(() => {});
    const subscription = registerDriveNotificationResponseListener();
    return () => subscription.remove();
  }, []);

  // Drive-start / drive-end transitions for the notification surface
  // and the battery-optimisation ask. Keyed on the session id so
  // lifecycle updates (lease renewals etc.) never re-fire it, and so
  // EVERY session-end path (partner ended it, heartbeat found it
  // ended, user left) converges here via session → null — the dismiss
  // is idempotent, so overlapping end paths are harmless.
  const driveSurfaceSessionIdRef = useRef<string | null>(null);
  const staleNotificationDismissedRef = useRef(false);
  useEffect(() => {
    const session = state.session;
    const inDrive =
      !!session && (session.status === 'waiting' || session.status === 'active');

    if (inDrive && session && driveSurfaceSessionIdRef.current !== session.id) {
      staleNotificationDismissedRef.current = false;
      driveSurfaceSessionIdRef.current = session.id;
      // Fresh interruption policy per drive + clear the previous
      // drive's leftover notices (never cleared at drive end: the
      // partner_ended notice must survive for the user to read).
      interruptionPolicyRef.current.reset();
      dismissInterruptionNotices();
      void ensureInterruptionNotificationSetup();
      // Fire-and-forget, never blocking drive start: the battery
      // exemption ask (once per install) and the notification
      // permission ask both belong to this moment — the user just
      // started (or rejoined) a drive and expects system prompts.
      void maybeRequestBatteryExemption(() => driveSurfaceSessionIdRef.current !== null);
      void (async () => {
        const granted = await requestDriveNotificationPermission();
        if (granted) {
          const song = musicRef.current.currentSong;
          showOrUpdateDriveNotification({
            songTitle: song?.title,
            songArtist: song?.artist,
            isPlaying: musicRef.current.isPlaying,
          });
        }
      })();
    }

    if (!session && driveSurfaceSessionIdRef.current) {
      driveSurfaceSessionIdRef.current = null;
      dismissDriveNotification();
    } else if (state.sessionRecoveryReady && !session && !staleNotificationDismissedRef.current) {
      // Clear any leftover sticky notification from a prior force-killed/expired drive.
      staleNotificationDismissedRef.current = true;
      dismissDriveNotification();
    }
  }, [state.session, state.sessionRecoveryReady]);

  // Keep the notification's song line current. The service dedupes by
  // content signature, so mirrors re-firing this effect with identical
  // content cost nothing, and callers racing the permission request
  // no-op inside the service until permission exists.
  useEffect(() => {
    if (!state.session) return;
    if (state.session.status !== 'waiting' && state.session.status !== 'active') return;
    const song = state.music.currentSong;
    showOrUpdateDriveNotification({
      songTitle: song?.title,
      songArtist: song?.artist,
      isPlaying: state.music.isPlaying,
    });
  }, [
    state.session?.id,
    state.session?.status,
    state.music.currentSong,
    state.music.isPlaying,
  ]);

  return (
    <AppStateContext.Provider value={state}>
      <AppDispatchContext.Provider value={dispatch}>
        <AppChannelContext.Provider value={activeChannel}>
          <SetupChannelContext.Provider value={setupChannel}>
            <OpenDestinationModalContext.Provider value={openDestinationModal}>
              <RetryRecoveryContext.Provider value={retrySessionRecovery}>
                {children}
              </RetryRecoveryContext.Provider>
            </OpenDestinationModalContext.Provider>
          </SetupChannelContext.Provider>
        </AppChannelContext.Provider>
      </AppDispatchContext.Provider>
    </AppStateContext.Provider>
  );
}

// ─── Broadcast Helpers ────────────────────────────────────────────────────────

// PR #34: these return the channel.send() promise ('ok' | 'timed
// out' | 'error') instead of discarding it, so senders that care
// (the vibes sheet) can reopen + toast on failure instead of
// silently losing the vibe. Fire-and-forget callers are unchanged.
export type BroadcastSendResult = 'ok' | 'timed out' | 'error';

// PR #40 offline queue: a vibe/message that fails on a weak link
// is queued (bounded, deduped, 60s expiry) and flushed when the
// channel resubscribes, instead of being lost. Callers see 'ok'
// because delivery is now the queue's job — the sheet closing is
// the honest optimistic state; an expired queue entry drops
// silently rather than buzzing the partner minutes late.
const queuedBroadcasts = new BroadcastOutbox(8, 60_000, CRITICAL_SEND_TIMEOUT_MS);

// PR-2 critical queue: destination/route/nav/session decisions must
// not vanish into a zombie socket or a backgrounded partner. Same
// bounded/deduped queue, longer TTL; latest intent wins per surface.
const criticalQueuedBroadcasts = new BroadcastOutbox(
  CRITICAL_QUEUE_MAX,
  CRITICAL_QUEUE_TTL_MS,
  CRITICAL_SEND_TIMEOUT_MS
);

export function flushQueuedBroadcasts(channel: RealtimeChannel): void {
  void criticalQueuedBroadcasts.flush(channel);
  void queuedBroadcasts.flush(channel);
}

export function clearQueuedBroadcasts(): void {
  queuedBroadcasts.clear();
  criticalQueuedBroadcasts.clear();
}

/**
 * Returns true when delivered OR queued (delivery is the queue's
 * job); callers must not claim partner receipt from this alone.
 */
async function sendCriticalOrQueue(
  channel: RealtimeChannel,
  event: string,
  payload: Record<string, unknown>,
  queueKey: string
): Promise<boolean> {
  await criticalQueuedBroadcasts.send(channel, event, payload, queueKey);
  return true;
}

async function sendOrQueue(
  channel: RealtimeChannel,
  event: string,
  payload: Record<string, unknown>,
  queueKey: string
): Promise<BroadcastSendResult> {
  await queuedBroadcasts.send(channel, event, payload, queueKey);
  return 'ok';
}

export function broadcastVibe(
  channel: RealtimeChannel,
  emoji: string,
  userName: string,
  message?: string,
  sourceUserId?: string,
  // Null/absent = Everyone (the default). A member id targets
  // exactly that driver; other receivers drop it silently.
  targetUserId?: string | null
): Promise<BroadcastSendResult> {
  return sendOrQueue(
    channel,
    'vibe_sent',
    {
      eventId: newEventId('vibe'),
      vibeEmoji: emoji,
      userName,
      message,
      sourceUserId,
      ...(targetUserId ? { targetUserId } : null),
    },
    `vibe:${emoji}:${message ?? ''}:${targetUserId ?? 'everyone'}`
  );
}

export function broadcastMessage(
  channel: RealtimeChannel,
  message: string,
  userName: string,
  emoji?: string,
  sourceUserId?: string,
  targetUserId?: string | null
): Promise<BroadcastSendResult> {
  return sendOrQueue(
    channel,
    'quick_message',
    {
      eventId: newEventId('msg'),
      message,
      userName,
      emoji,
      sourceUserId,
      ...(targetUserId ? { targetUserId } : null),
    },
    `msg:${message}:${targetUserId ?? 'everyone'}`
  );
}

// PR-4: this device's destination-broadcast sequence. Strictly
// increasing even for same-millisecond set→clear, so the partner's
// monotonic receive check can order every intent.
let lastDestinationBroadcastVersion = 0;
function nextDestinationBroadcastVersion(): number {
  lastDestinationBroadcastVersion = nextMonotonicVersion(
    lastDestinationBroadcastVersion,
    Date.now()
  );
  return lastDestinationBroadcastVersion;
}

export function broadcastDestinationSet(
  channel: RealtimeChannel,
  destination: DestinationData,
  userName: string,
  userId: string,
  /** Version the server stored it under; orders it on every phone. */
  serverVersion?: number | null
): void {
  // Run-2 Low: destination coordinates + userId must not land in
  // release logcat. Dev-only, and even then name-only.
  if (__DEV__) {
    console.log('[destination_set] broadcasting destination:', destination.name);
  }
  void sendCriticalOrQueue(
    channel,
    'destination_set',
    {
      eventId: newEventId('dest-set'),
      destination,
      userName,
      sourceUserId: userId,
      version: nextDestinationBroadcastVersion(),
      ...(serverVersion ? { serverVersion } : null),
    },
    criticalQueueKey.destination
  );
}

export function broadcastDestinationClear(
  channel: RealtimeChannel,
  userName: string,
  userId: string,
  serverVersion?: number | null
): void {
  void sendCriticalOrQueue(channel, 'destination_cleared', {
      eventId: newEventId('dest-clr'),
      userName,
      sourceUserId: userId,
      version: nextDestinationBroadcastVersion(),
      ...(serverVersion ? { serverVersion } : null),
    }, criticalQueueKey.destination);
}

export function broadcastNavigationStarted(
  channel: RealtimeChannel,
  userName: string,
  userId: string
): void {
  void sendCriticalOrQueue(channel, 'navigation_started', {
      eventId: newEventId('nav-start'),
      userName,
      sourceUserId: userId,
      
    }, criticalQueueKey.navigation);
}

export function broadcastNavigationStopped(
  channel: RealtimeChannel,
  userName: string,
  userId: string
): void {
  void sendCriticalOrQueue(channel, 'navigation_stopped', {
      eventId: newEventId('nav-stop'),
      userName,
      sourceUserId: userId,
      version: Date.now(),
    }, criticalQueueKey.navigation);
}

/**
 * Navigation ENDED (arrived or manually stopped), as distinct from
 * navigation_stopped's invite-clearing semantics: the partner gets a
 * "Navigation Ended" notification naming the outcome. Sent only from
 * genuine user-facing end points in ActiveDriveScreen (arrival, the
 * stop control, destination clear while navigating) — never from
 * internal state resets.
 */
export function broadcastNavigationEnded(
  channel: RealtimeChannel,
  reason: 'arrived' | 'stopped',
  userName: string,
  userId: string,
  destinationName?: string,
  // 'meet' when the partner was the destination (PR #33): the
  // receiver copy becomes "arrived at your location", not a
  // destination that never existed.
  journeyKind?: 'meet'
): void {
  void sendCriticalOrQueue(channel, 'navigation_ended', {
      eventId: newEventId('nav-ended'),
      reason,
      byUserId: userId,
      byName: userName,
      destinationName,
      journeyKind,
      sourceUserId: userId,
      version: Date.now(),
    }, criticalQueueKey.navigation);
}

export function broadcastMusicInvite(
  channel: RealtimeChannel,
  song: Song,
  positionMs: number,
  userName: string,
  userId: string,
  eventId?: string,
  eventSeq?: number,
  clockOffsetMs: number = 0,
  options?: { pathSwitch?: boolean; forcedSafePath?: boolean }
): void {
  const actualEventId = eventId || newEventId('music-inv');
  // Selector registers the outgoing group handshake (ready-set,
  // hybrid timeout, start-once) before the invite goes out.
  registerOutgoingInvite(actualEventId, song.id, Date.now(), userId, eventSeq ?? 1);
  channel.send({
    type: 'broadcast',
    event: 'music_invite',
    payload: {
      eventId: actualEventId,
      eventSeq: eventSeq ?? 1,
      songId: song.id,
      song,
      audioUrl: song.audioUrl,
      userName,
      sourceUserId: userId,
      // Lease transfer on select: selector is tick authority.
      authorityUserId: userId,
      positionMs,
      serverTimestamp: Date.now() + clockOffsetMs,
      // Background-safe migration flags (PR #23). Spread in ONLY
      // when set, so a normal selection invite stays byte-identical
      // to what older builds send and receive.
      ...(options?.pathSwitch ? { pathSwitch: true } : null),
      ...(options?.forcedSafePath ? { forcedSafePath: true } : null),
    },
  });
}

/**
 * Group drives: tell the roster I left (they continue without me).
 * Best-effort wake-up only — the POST /leave is the truth and every
 * member's heartbeat converges membership within 20s regardless.
 */
export function broadcastParticipantLeft(
  channel: RealtimeChannel,
  sourceUserId?: string,
  userName?: string
): void {
  void sendCriticalOrQueue(
    channel,
    'participant_left',
    {
      eventId: newEventId('participant-left'),
      sourceUserId,
      userName,
    },
    criticalQueueKey.sessionDecision
  );
}

/** Host code controls mirrored to the group (see code_rotated handler). */
export function broadcastCodeRotated(
  channel: RealtimeChannel,
  code: string,
  sourceUserId?: string
): void {
  void sendCriticalOrQueue(
    channel,
    'code_rotated',
    { eventId: newEventId('code-rotated'), code, sourceUserId },
    criticalQueueKey.sessionDecision
  );
}

export function broadcastCodeLockChanged(
  channel: RealtimeChannel,
  locked: boolean,
  sourceUserId?: string
): void {
  void sendCriticalOrQueue(
    channel,
    'code_lock_changed',
    { eventId: newEventId('code-lock'), locked, sourceUserId },
    criticalQueueKey.sessionDecision
  );
}

export function broadcastSessionDecision(
  channel: RealtimeChannel,
  action: 'keep_6h' | 'end_1h' | 'end_2h' | 'end_now',
  leaseExpiresAt?: string,
  maxExpiresAt?: string,
  scheduledEndAt?: string | null,
  checkinId?: string,
  userName?: string,
  sourceUserId?: string
): void {
  void sendCriticalOrQueue(channel, 'session_decision', {
      eventId: newEventId('session-decision'),
      action,
      leaseExpiresAt,
      maxExpiresAt,
      scheduledEndAt,
      checkinId,
      userName,
      sourceUserId,
    }, criticalQueueKey.sessionDecision);
}

/**
 * broadcastSessionDecision with delivery confirmation, for the one
 * decision that must not be lost: end_now. channel.send resolves 'ok'
 * only when the server accepted the broadcast; the fire-and-forget
 * version swallowed every failure, so a send dropped while the
 * socket was reconnecting left the partner sitting in a dead drive
 * until their next heartbeat. This awaits the first ack with a hard
 * cap and retries once — bounded at ~2.2s worst case, typically
 * <200ms — and reports whether delivery was confirmed. The
 * PATCH /end row update (postgres_changes) and the 20s heartbeat
 * remain as backstops when even this fails.
 */
export async function broadcastSessionDecisionAcked(
  channel: RealtimeChannel,
  action: 'keep_6h' | 'end_1h' | 'end_2h' | 'end_now',
  leaseExpiresAt?: string,
  maxExpiresAt?: string,
  scheduledEndAt?: string | null,
  checkinId?: string,
  userName?: string,
  sourceUserId?: string
): Promise<boolean> {
  // One idempotency key for the intent: the retry reuses it, so a
  // first send that landed but lost its ack is deduped receiver-side
  // instead of ending the drive twice.
  const eventId = newEventId('session-decision');
  const sendOnce = async (): Promise<string> => {
    try {
      const result: unknown = await Promise.race([
        channel.send({
          type: 'broadcast',
          event: 'session_decision',
          payload: {
            eventId,
            action,
            leaseExpiresAt,
            maxExpiresAt,
            scheduledEndAt,
            checkinId,
            userName,
            sourceUserId,
          },
        }),
        new Promise<string>((resolve) => setTimeout(() => resolve('cap'), 900)),
      ]);
      return typeof result === 'string' ? result : 'error';
    } catch {
      return 'error';
    }
  };
  if ((await sendOnce()) === 'ok') return true;
  await new Promise((r) => setTimeout(r, 400));
  return (await sendOnce()) === 'ok';
}

export function broadcastMusicPause(
  channel: RealtimeChannel,
  positionMs: number,
  userName: string,
  songId: string,
  authorityUserId: string,
  requestingUserId: string,
  eventId?: string,
  revision?: number,
  sessionId?: string,
  clockOffsetMs: number = 0
): void {
  if (!songId || !requestingUserId) {
    console.warn('[broadcastMusicPause] Cannot broadcast pause without songId and requestingUserId');
    return;
  }
  const rev = revision ?? 1;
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
      revision: rev,
      eventSeq: rev,
      serverTimestamp: Date.now() + clockOffsetMs,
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
  eventId?: string,
  revision?: number,
  sessionId?: string,
  clockOffsetMs: number = 0,
  startAtServerMs?: number
): void {
  if (!songId || !requestingUserId) {
    console.warn('[broadcastMusicResume] Cannot broadcast resume without songId and requestingUserId');
    return;
  }
  const rev = revision ?? 1;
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
      revision: rev,
      eventSeq: rev,
      serverTimestamp: Date.now() + clockOffsetMs,
      startAtServerMs,
    },
  }).catch(() => {});
}

export function broadcastMusicSeek(
  channel: RealtimeChannel,
  positionMs: number,
  songId: string,
  authorityUserId: string,
  requestingUserId: string,
  eventId?: string,
  revision?: number,
  sessionId?: string,
  clockOffsetMs: number = 0
): void {
  if (!songId || !requestingUserId || typeof positionMs !== 'number' || !isFinite(positionMs) || positionMs < 0) {
    console.warn('[broadcastMusicSeek] Cannot broadcast seek with invalid parameters');
    return;
  }
  const rev = revision ?? 1;
  channel.send({
    type: 'broadcast',
    event: 'music_seek',
    payload: {
      positionMs: Math.max(0, Math.round(positionMs)),
      songId,
      authorityUserId: authorityUserId || requestingUserId,
      requestingUserId,
      eventId,
      revision: rev,
      eventSeq: rev,
      serverTimestamp: Date.now() + clockOffsetMs,
    },
  }).catch(() => {});
}

export function broadcastMusicPlay(
  channel: RealtimeChannel,
  song: Song,
  positionMs: number,
  userName: string,
  userId?: string,
  eventId?: string,
  revision?: number,
  clockOffsetMs: number = 0
): void {
  const evId = eventId || newEventId('music-play');
  broadcastMusicInvite(channel, song, positionMs, userName, userId || '', evId, revision, clockOffsetMs);
}

export async function broadcastRouteProposal(
  channel: RealtimeChannel,
  proposal: {
    proposalId?: string;
    proposerUserId?: string;
    proposerName?: string;
    destination?: { name: string };
    destinationName?: string;
    routeId?: string;
    routeTitle?: string;
    alternativeRouteSummary: string;
    corridorRoads?: string[];
    distanceMeters?: number;
    durationSeconds?: number;
    deltaDistanceMeters?: number;
    deltaDurationSeconds?: number;
    destinationVersion?: number;
  },
  sessionId?: string
): Promise<boolean> {
  const destName = proposal.destinationName || proposal.destination?.name || '';
  const proposalId = proposal.proposalId || newEventId('prop');
  const corridorRoads = (proposal.corridorRoads ?? [])
    .filter((r) => typeof r === 'string' && r.trim().length > 0)
    .map((r) => r.trim().slice(0, 100))
    .slice(0, 6);
  const allowlistedPayload = {
    // The backend MUST persist under the same id the partner was
    // broadcast: it used to mint its own, so the partner's decision
    // POST named an id the backend had never seen (NOT_FOUND) and
    // the persisted proposal stayed pending until expiry.
    proposalId,
    destinationName: destName,
    // Route identity must survive the backend round-trip: without routeId /
    // routeTitle the canonical proposal came back anonymous and the
    // partner's "Keep New Route" accept could never match (or switch to)
    // the proposed route — it silently closed the popup and kept theirs.
    routeId: proposal.routeId,
    routeTitle: proposal.routeTitle || proposal.alternativeRouteSummary,
    alternativeRouteSummary: proposal.alternativeRouteSummary,
    corridorRoads,
    distanceMeters: Math.round(proposal.distanceMeters ?? 0),
    durationSeconds: Math.round(proposal.durationSeconds ?? 0),
    deltaDistanceMeters: Math.round(proposal.deltaDistanceMeters ?? 0),
    deltaDurationSeconds: Math.round(proposal.deltaDurationSeconds ?? 0),
    destinationVersion: proposal.destinationVersion,
  };

  const broadcastPayload = {
    id: proposalId,
    proposalId,
    proposerUserId: proposal.proposerUserId,
    proposerName: proposal.proposerName || 'Driver',
    destinationName: destName,
    routeId: proposal.routeId,
    routeTitle: proposal.routeTitle || proposal.alternativeRouteSummary,
    alternativeRouteSummary: proposal.alternativeRouteSummary,
    corridorRoads,
    distanceMeters: proposal.distanceMeters ?? 0,
    durationSeconds: proposal.durationSeconds ?? 0,
    routeSummary: {
      summary: proposal.alternativeRouteSummary,
      distanceMeters: proposal.distanceMeters ?? 0,
      durationSeconds: proposal.durationSeconds ?? 0,
      deltaDistanceMeters: proposal.deltaDistanceMeters ?? 0,
      deltaDurationSeconds: proposal.deltaDurationSeconds ?? 0,
    },
    deltaDistanceMeters: proposal.deltaDistanceMeters ?? 0,
    deltaDurationSeconds: proposal.deltaDurationSeconds ?? 0,
    status: 'pending',
    createdAt: Date.now(),
    destinationVersion: proposal.destinationVersion,
    expiresInMs: PROPOSAL_WINDOW_MS,
  };

  // 1. Broadcast FIRST. The partner's popup must not wait on a backend
  // round-trip — authFetch awaits a token fetch and the backend may be
  // cold-starting, which made route changes feel frozen for seconds. The
  // local payload already carries the full route identity.
  const sent = await sendCriticalOrQueue(
    channel,
    'route_proposal',
    broadcastPayload,
    criticalQueueKey.routeProposal(broadcastPayload.proposalId)
  );

  // 2. Persist to the backend fire-and-forget (audit trail + the reconnect
  // catch-up path reads it back). Never blocks the live flow.
  if (sessionId) {
    authFetch(`/api/sessions/${sessionId}/route-proposal`, {
      method: 'POST',
      body: JSON.stringify(allowlistedPayload),
    })
      .then(async (res) => {
        if (!res.ok) {
          const errJson = await res.json().catch(() => ({}));
          console.warn('[broadcastRouteProposal] Backend rejected proposal:', errJson);
        }
      })
      .catch((err) => {
        console.warn('[broadcastRouteProposal] Backend network error:', err);
      });
  }

  return sent;
}

export async function broadcastRouteDecision(
  channel: RealtimeChannel,
  proposalId: string,
  decision: 'accepted' | 'rejected',
  decisionUserName: string,
  decisionUserId: string,
  sessionId?: string,
  alternativeRouteSummary?: string
): Promise<boolean> {
  // 1. Broadcast FIRST (same reasoning as broadcastRouteProposal: the
  // partner should see the decision immediately, not after a REST call).
  const sent = await sendCriticalOrQueue(
    channel,
    'route_decision',
    {
      eventId: newEventId('route-decision'),
      proposalId,
      decision,
      decisionUserName,
      decisionUserId,
      alternativeRouteSummary,
      timestamp: Date.now(),
    },
    criticalQueueKey.routeDecision(proposalId)
  );

  // 2. Persist fire-and-forget.
  if (sessionId) {
    authFetch(`/api/sessions/${sessionId}/route-proposal/${proposalId}/decision`, {
      method: 'POST',
      body: JSON.stringify({ decision }),
    })
      .then((res) => {
        if (!res.ok) {
          console.warn('[broadcastRouteDecision] Backend rejected decision');
        }
      })
      .catch((err) => {
        console.warn('[broadcastRouteDecision] Backend network error:', err);
      });
  }

  return sent;
}

// Module-level mirror of the provider's clock offset so UI components
// (MusicTab) can compute server timestamps for scheduled actions.
let sharedClockOffsetMs = 0;
let sharedClockQuality: { rttMs: number | null; jitterMs: number } = { rttMs: null, jitterMs: 0 };
/** Counter for the next play, pause, seek or skip on this phone. */
export function mintMusicSeq(previous: number | null | undefined): number {
  return nextMusicSeq(previous, Date.now() + getClockOffsetMs());
}

export function getClockOffsetMs(): number {
  return sharedClockOffsetMs;
}
export function getClockQuality(): { rttMs: number | null; jitterMs: number } {
  return sharedClockQuality;
}

// ─── Pending music invite (late join) ─────────────────────────────────────
// Same registration pattern as locationService's setChannelProvider: the
// provider registers the live accept/dismiss closures for the currently
// pending invite, and components (the Music tab's join card) invoke them
// through these module-level functions. Both no-op safely when nothing
// is pending, so callers never need to know whether an invite is live.
let pendingInviteHandlers: { accept: () => void; dismiss: () => void } | null = null;

export function registerPendingInviteHandlers(
  handlers: { accept: () => void; dismiss: () => void } | null
): void {
  pendingInviteHandlers = handlers;
}

export function acceptPendingMusicInvite(): void {
  pendingInviteHandlers?.accept();
}

export function dismissPendingMusicInvite(): void {
  pendingInviteHandlers?.dismiss();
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

export function useRetrySessionRecovery(): () => Promise<void> {
  return useContext(RetryRecoveryContext);
}

/**
 * Subscribe to a narrow slice of AppState (PR #41). Re-renders only
 * when the selected value changes under `equality` (default
 * Object.is). Use for hot components (MusicTab, ActiveDriveScreen)
 * so GPS/partner/position dispatches that don't touch their slice
 * cost them nothing. The selector may return primitives or stable
 * sub-objects; pass shallowEqual/musicSliceEqual for derived shapes.
 */
export function useAppSelector<T>(
  selector: (state: AppState) => T,
  equality: (a: T, b: T) => boolean = Object.is
): T {
  const cacheRef = useRef<{ state: AppState; result: T } | null>(null);
  const selectorRef = useRef(selector);
  selectorRef.current = selector;
  const equalityRef = useRef(equality);
  equalityRef.current = equality;

  const getSnapshot = useCallback((): T => {
    const state = appSelectorStore.getState();
    const cache = cacheRef.current;
    if (cache && cache.state === state) return cache.result;
    const next = selectorRef.current(state);
    if (cache && equalityRef.current(cache.result, next)) {
      // Slice unchanged under equality: keep the old identity so
      // useSyncExternalStore sees no change and skips the render.
      cacheRef.current = { state, result: cache.result };
      return cache.result;
    }
    cacheRef.current = { state, result: next };
    return next;
  }, []);

  return useSyncExternalStore(
    appSelectorStore.subscribe,
    getSnapshot,
    getSnapshot
  );
}
