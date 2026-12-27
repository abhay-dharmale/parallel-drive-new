/**
 * spotifyConnect.ts — Spotify Connect device selection + error
 * taxonomy (PR #35). Pure logic, no React Native imports.
 *
 * Root cause this fixes: prepare() only accepted a device Spotify
 * already reported as `is_active`. In a solo session where the
 * Spotify app was installed but not currently playing, the phone
 * appears in /me/player/devices as an INACTIVE Smartphone — so every
 * top-track tap failed prepare() and the UI showed the generic
 * "Couldn't Start That Track". The active-only rule existed for a
 * real reason (audit R2-2: never start the shared track on a home
 * speaker or someone else's session via devices[0]), so the fix is
 * narrow, not a revert:
 *
 * - An active device is used as-is (the user is already listening
 *   there — including a speaker they chose).
 * - With no active device, only the user's own phone/tablet may be
 *   woken via the Connect transfer endpoint: type Smartphone/Tablet,
 *   not restricted, and either the device this app last played on
 *   (persisted) or the ONLY such device in the list. Multiple
 *   inactive phones with no last-used match is ambiguous — starting
 *   audio on a random phone is worse than asking the user to open
 *   Spotify, so that case is an actionable error, not a guess.
 * - Inactive speakers/TVs/computers are never transfer targets.
 */

export interface SpotifyDevice {
  id?: string | null;
  is_active?: boolean;
  is_restricted?: boolean;
  is_private_session?: boolean;
  name?: string;
  type?: string;
  volume_percent?: number | null;
}

export interface ConnectDeviceChoice {
  deviceId: string;
  deviceName: string;
  /** True when playback must be transferred to wake the device. */
  needsTransfer: boolean;
  reason: 'active' | 'last_used_phone' | 'only_phone';
}

export type NoDeviceReason =
  | 'no_devices' // Spotify app not running anywhere / not installed
  | 'no_phone' // devices exist but none is a wakeable phone/tablet
  | 'ambiguous_phones'; // several inactive phones, none is last-used

export type ConnectSelection =
  | { ok: true; choice: ConnectDeviceChoice }
  | { ok: false; reason: NoDeviceReason };

const WAKEABLE_TYPES = new Set(['smartphone', 'tablet']);

function isWakeablePhone(d: SpotifyDevice): boolean {
  return (
    !!d.id &&
    !d.is_restricted &&
    WAKEABLE_TYPES.has((d.type || '').toLowerCase())
  );
}

export function selectConnectDevice(
  devices: SpotifyDevice[],
  lastUsedDeviceId?: string | null
): ConnectSelection {
  const usable = (devices || []).filter((d) => d && d.id && !d.is_restricted);
  if (usable.length === 0) return { ok: false, reason: 'no_devices' };

  const active = usable.find((d) => d.is_active);
  if (active?.id) {
    return {
      ok: true,
      choice: {
        deviceId: active.id,
        deviceName: active.name || 'Spotify device',
        needsTransfer: false,
        reason: 'active',
      },
    };
  }

  const phones = usable.filter(isWakeablePhone);
  if (phones.length === 0) return { ok: false, reason: 'no_phone' };

  if (lastUsedDeviceId) {
    const last = phones.find((d) => d.id === lastUsedDeviceId);
    if (last?.id) {
      return {
        ok: true,
        choice: {
          deviceId: last.id,
          deviceName: last.name || 'your phone',
          needsTransfer: true,
          reason: 'last_used_phone',
        },
      };
    }
  }

  if (phones.length === 1 && phones[0].id) {
    return {
      ok: true,
      choice: {
        deviceId: phones[0].id,
        deviceName: phones[0].name || 'your phone',
        needsTransfer: true,
        reason: 'only_phone',
      },
    };
  }

  return { ok: false, reason: 'ambiguous_phones' };
}

/** Known-free tiers. `undefined` (plan hidden by Spotify in
 * Development Mode) is NOT free and NOT premium — it is unknown, and
 * the only honest test is attempting Connect and reading Spotify's
 * answer. Treating hidden as free would disable Connect for Premium
 * users; treating it as premium would promise what may 403. */
export function isKnownFreeProduct(product?: string | null): boolean {
  return product === 'free' || product === 'open';
}

export type PlaybackErrorKind =
  | 'no_device'
  | 'premium_required'
  | 'not_connected'
  | 'auth_expired'
  | 'forbidden'
  | 'rate_limited'
  | 'network'
  | 'timeout'
  | 'invalid_track'
  | 'unknown';

export type PlaybackErrorAction =
  | 'open_spotify'
  | 'reconnect_spotify'
  | 'retry'
  | 'none';

export interface PlaybackErrorInfo {
  kind: PlaybackErrorKind;
  title: string;
  message: string;
  action: PlaybackErrorAction;
  /** A cross-matched in-app stream is worth trying after this. */
  fallbackEligible: boolean;
}

export function noDeviceError(reason: NoDeviceReason): PlaybackErrorInfo {
  const message =
    reason === 'no_devices'
      ? 'Spotify isn’t running on this phone. Open Spotify once so it can receive playback, then tap the track again.'
      : reason === 'ambiguous_phones'
        ? 'Several phones are signed in to Spotify and none is active. Open Spotify on this phone, then tap the track again.'
        : 'No phone is available for Spotify playback. Open Spotify on this phone, then tap the track again.';
  return {
    kind: 'no_device',
    title: 'Open Spotify to Play',
    message,
    action: 'open_spotify',
    fallbackEligible: true,
  };
}

export function premiumRequiredError(planHidden: boolean): PlaybackErrorInfo {
  return {
    kind: 'premium_required',
    title: 'Spotify Premium Needed',
    message: planHidden
      ? 'Spotify refused remote playback — Connect needs Premium (your plan is hidden by Spotify, so we tried). Playing the in-app version instead if one matches.'
      : 'Spotify Connect playback needs Premium. Playing the in-app version instead if one matches.',
    action: 'none',
    fallbackEligible: true,
  };
}

/**
 * Classify a Spotify Web API playback failure from status + body.
 * Spotify's error body is { error: { status, message, reason } };
 * reason PREMIUM_REQUIRED / NO_ACTIVE_DEVICE distinguish cases that
 * share a status code and used to collapse into one generic toast.
 */
export function classifySpotifyPlaybackError(
  status: number,
  bodyText: string,
  opts?: { product?: string | null }
): PlaybackErrorInfo {
  let message = '';
  let reason = '';
  try {
    const parsed = JSON.parse(bodyText);
    message = String(parsed?.error?.message || '');
    reason = String(parsed?.error?.reason || '');
  } catch {
    message = (bodyText || '').slice(0, 200);
  }
  const hay = `${reason} ${message}`.toLowerCase();

  if (status === 401) {
    return {
      kind: 'auth_expired',
      title: 'Spotify Session Expired',
      message: 'Your Spotify login expired. Reconnect Spotify, then tap the track again.',
      action: 'reconnect_spotify',
      fallbackEligible: true,
    };
  }
  if (status === 404 || hay.includes('no_active_device') || hay.includes('device not found')) {
    return noDeviceError('no_devices');
  }
  if (status === 403 && (hay.includes('premium') || isKnownFreeProduct(opts?.product))) {
    return premiumRequiredError(!opts?.product);
  }
  if (status === 403) {
    return {
      kind: 'forbidden',
      title: 'Spotify Refused Playback',
      message: message
        ? `Spotify said: “${message}”. Check the account is allowed on this app, or play the in-app version.`
        : 'Spotify refused playback for this account. Play the in-app version instead if one matches.',
      action: 'none',
      fallbackEligible: true,
    };
  }
  if (status === 429) {
    return {
      kind: 'rate_limited',
      title: 'Spotify Is Busy',
      message: 'Spotify rate-limited playback. Wait a few seconds and tap the track again.',
      action: 'retry',
      fallbackEligible: false,
    };
  }
  if (status >= 500) {
    return {
      kind: 'network',
      title: 'Spotify Unavailable',
      message: 'Spotify had a server problem starting that track. Tap to retry.',
      action: 'retry',
      fallbackEligible: true,
    };
  }
  return {
    kind: 'unknown',
    title: 'Couldn’t Start That Track',
    message: message
      ? `Spotify said: “${message}”. Tap to retry or try another song.`
      : 'That track did not start. Check your connection and try again.',
    action: 'retry',
    fallbackEligible: true,
  };
}

export function networkPlaybackError(timedOut: boolean): PlaybackErrorInfo {
  return timedOut
    ? {
        kind: 'timeout',
        title: 'Spotify Took Too Long',
        message: 'Starting that track timed out — check your connection and tap to retry.',
        action: 'retry',
        fallbackEligible: true,
      }
    : {
        kind: 'network',
        title: 'No Connection',
        message: 'Couldn’t reach Spotify — check your network and tap to retry.',
        action: 'retry',
        fallbackEligible: true,
      };
}

/**
 * What a /me/player poll says about the song this app started.
 * 'replaced': the driver put on something else in Spotify; it is not
 * ours to pause. `seen`: a poll has already shown our song, since the
 * first ones after a start can still describe the previous one.
 */
export function connectPollOutcome(input: {
  startedUri: string;
  seen: boolean;
  lastPositionMs: number;
  /** Length of our song, from an earlier poll; 0 if unknown. */
  durationMs: number;
  data: any;
}): 'mine' | 'finished' | 'replaced' {
  const item = input.data?.item;
  if (!input.seen || !item?.uri) return 'mine';
  const nearEnd = input.durationMs > 0 && input.lastPositionMs >= input.durationMs - 4000;
  if (item.uri === input.startedUri || item.linked_from?.uri === input.startedUri) {
    const rewound = !input.data.is_playing && (input.data.progress_ms ?? 0) < 1500;
    return nearEnd && rewound ? 'finished' : 'mine';
  }
  return nearEnd ? 'finished' : 'replaced';
}
