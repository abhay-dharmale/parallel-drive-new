/**
 * destinationSync.ts — how the shared destination changes on this
 * phone (pure). Three writers meet here: my own change (shown at
 * once, then confirmed or undone by the server), another driver's
 * broadcast, and the server's row on reconnect. The server's version
 * number orders them; it is kept apart from the older per-sender
 * broadcast counter, which only orders one phone's own messages.
 */
import { DESTINATION_COOLDOWN_MS, type DestinationLastChange } from './groupSemantics';

export interface SharedDestination {
  name: string;
  lat: number;
  lng: number;
}

export interface DestinationSlice {
  myDestination: SharedDestination | null;
  destinationVersion: number;
  /** Server version of myDestination; null when not known. */
  destinationServerVersion: number | null;
  destinationLastChange: DestinationLastChange | null;
  routeProposal: unknown;
  routeProposalQueue: readonly unknown[];
  outgoingRouteProposal: unknown;
  /** My change awaiting the server, with everything it replaced. */
  pendingDestination: { changeId: string; before: DestinationBefore } | null;
}

type DestinationBefore = Omit<DestinationSlice, 'pendingDestination'>;

export interface DestinationChange {
  destination: SharedDestination | null;
  version?: number;
  serverVersion?: number | null;
  lastChange?: DestinationLastChange | null;
  /** Set for my own optimistic change. */
  changeId?: string;
}

const NAME_MAX = 200;
/** A forged huge version would outrank every real change. */
const MAX_VERSION_JUMP = 1_000;

export function serverVersionOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** A destination received from another phone, or null if unusable. */
export function parseDestination(raw: unknown): SharedDestination | null {
  if (!raw || typeof raw !== 'object') return null;
  const { name, lat, lng } = raw as Record<string, unknown>;
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > NAME_MAX) return null;
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;
  if (!(Math.abs(lat) <= 90) || !(Math.abs(lng) <= 180)) return null;
  return { name: trimmed, lat, lng };
}

export function sameDestination(
  a: SharedDestination | null | undefined,
  b: SharedDestination | null | undefined
): boolean {
  if (!a || !b) return !a && !b;
  return a.name === b.name && a.lat === b.lat && a.lng === b.lng;
}

/** Any change makes open route suggestions obsolete. */
export function applyDestination<S extends DestinationSlice>(
  state: S,
  change: DestinationChange,
  nowMs: number
): S {
  const before: DestinationBefore = {
    myDestination: state.myDestination,
    destinationVersion: state.destinationVersion,
    destinationServerVersion: state.destinationServerVersion,
    destinationLastChange: state.destinationLastChange,
    routeProposal: state.routeProposal,
    routeProposalQueue: state.routeProposalQueue,
    outgoingRouteProposal: state.outgoingRouteProposal,
  };
  return {
    ...state,
    myDestination: change.destination,
    destinationVersion: change.version ?? nowMs,
    destinationServerVersion: serverVersionOf(change.serverVersion),
    destinationLastChange:
      change.lastChange !== undefined ? change.lastChange : state.destinationLastChange,
    routeProposal: null,
    routeProposalQueue: [],
    outgoingRouteProposal: null,
    pendingDestination: change.changeId ? { changeId: change.changeId, before } : null,
  };
}

/** The server accepted my change as `serverVersion`. */
export function confirmDestination<S extends DestinationSlice>(
  state: S,
  change: DestinationChange & { changeId: string },
  nowMs: number
): S {
  const version = serverVersionOf(change.serverVersion);
  if (state.pendingDestination?.changeId === change.changeId) {
    return { ...state, destinationServerVersion: version, pendingDestination: null };
  }
  // Something else was shown meanwhile; the higher version stands.
  if (version === null || version <= (state.destinationServerVersion ?? 0)) return state;
  return applyDestination(state, { ...change, changeId: undefined }, nowMs);
}

/** The server refused: restore exactly what my change replaced. */
export function rollbackDestination<S extends DestinationSlice>(state: S, changeId: string): S {
  const pending = state.pendingDestination;
  if (pending?.changeId !== changeId) return state;
  return { ...state, ...pending.before, pendingDestination: null };
}

/** Is this server row newer than what is shown? (reconnect catch-up) */
export function serverRowIsNews(
  state: Pick<DestinationSlice, 'destinationServerVersion' | 'pendingDestination'>,
  rowVersion: unknown
): boolean {
  const row = serverVersionOf(rowVersion);
  const known = state.destinationServerVersion;
  const base = state.pendingDestination
    ? state.pendingDestination.before.destinationServerVersion
    : known;
  if (row === null || base === null) return true;
  return state.pendingDestination ? row > base : row >= base;
}

const FLOOD_WINDOW_MS = 10_000;
const FLOOD_MAX = 5;

/**
 * May another driver's broadcast change my destination?
 * Versioned (the server already applied its rules): newest wins.
 * Unversioned (older app, or it never reached the server): the same
 * 8s other-person cooldown the server enforces. Either way one phone
 * cannot flip everyone's destination without limit.
 */
export function admitDestinationChange(input: {
  senderId: string;
  serverVersion: unknown;
  knownServerVersion: number | null;
  lastChange: DestinationLastChange | null;
  recentBySender: Map<string, number[]>;
  nowMs: number;
}): { ok: boolean; serverVersion: number | null } {
  const { senderId, knownServerVersion: known, lastChange, recentBySender, nowMs } = input;
  let version = serverVersionOf(input.serverVersion);
  if (version !== null && known !== null && version > known + MAX_VERSION_JUMP) version = null;

  if (version !== null) {
    if (known !== null && version <= known) return { ok: false, serverVersion: version };
  } else if (
    lastChange &&
    lastChange.userId !== senderId &&
    Math.abs(nowMs - lastChange.atMs) < DESTINATION_COOLDOWN_MS
  ) {
    return { ok: false, serverVersion: null };
  }

  const recent = (recentBySender.get(senderId) ?? []).filter((at) => nowMs - at < FLOOD_WINDOW_MS);
  if (recent.length >= FLOOD_MAX) return { ok: false, serverVersion: version };
  recentBySender.set(senderId, [...recent, nowMs]);
  return { ok: true, serverVersion: version };
}
