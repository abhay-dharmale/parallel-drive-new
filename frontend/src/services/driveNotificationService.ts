/**
 * driveNotificationService.ts
 *
 * The persistent "drive running" system notification with music
 * transport controls (Previous / Play-Pause / Next).
 *
 * Why this exists alongside the location foreground-service
 * notification: that notification belongs to the location service —
 * Android gives it no media controls and the app cannot restyle it.
 * During a drive the user needs a shade/lock-screen surface that
 * proves the session is alive and can drive playback without
 * reopening the app, so this service presents ONE sticky notification
 * (fixed identifier — re-presenting with the same identifier is the
 * update mechanism) in a 'drive-music' category whose actions are
 * routed to the Music tab's own transport handlers.
 *
 * It is a control surface, not an alert: the notification handler
 * suppresses banners and sounds for it, and it never sets a badge.
 */

import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import { INTERRUPTION_OPEN_ACTION_ID } from './interruptionNotifications';
import { getNotificationPreferences } from './notificationSettingsService';

// Fixed identifier: re-presenting under the same identifier replaces
// the visible notification, which is how song/transport updates land
// without stacking duplicates in the shade.
export const DRIVE_NOTIFICATION_ID = 'pd-drive-session';
export const DRIVE_NOTIFICATION_CHANNEL_ID = 'drive-session';
export const DRIVE_MUSIC_CATEGORY_ID = 'drive-music';
/** Same buttons, with Play instead of Pause. */
export const DRIVE_MUSIC_PAUSED_CATEGORY_ID = 'drive-music-paused';

export const DRIVE_ACTION_PREVIOUS = 'pd-prev';
export const DRIVE_ACTION_TOGGLE = 'pd-toggle';
export const DRIVE_ACTION_NEXT = 'pd-next';

export interface DriveTransportHandlers {
  togglePlayPause: () => void;
  next: () => void;
  previous: () => void;
}

export interface DriveNotificationContent {
  songTitle?: string;
  songArtist?: string;
  isPlaying?: boolean;
}

// Same registration pattern as registerPendingInviteHandlers in
// AppContext (and setChannelProvider in locationService): the Music
// tab registers its live transport closures while mounted, and the
// notification response listener invokes them through this module.
// Playback can only start from the Music tab, and the tab stays
// mounted after its first visit, so by the time a song exists the
// handlers exist; before that the actions no-op safely.
let transportHandlers: DriveTransportHandlers | null = null;

export function registerDriveTransportHandlers(
  handlers: DriveTransportHandlers | null
): void {
  transportHandlers = handlers;
}

/**
 * Invoke the Music tab's registered transport handler from another
 * surface (drive-screen mini-player, PR #39). Same handlers the
 * notification actions call, so sync broadcasts can never diverge.
 * Returns false when no handlers are registered (music tab never
 * mounted) so the caller can fall back to opening the Music tab.
 */
export function invokeDriveTransport(
  action: 'togglePlayPause' | 'next' | 'previous'
): boolean {
  if (!transportHandlers) return false;
  transportHandlers[action]();
  return true;
}

// When the user pauses from the notification shade, playback
// stopping is their own doing — the music-stopped interruption
// alert must not fire for it. The response listener stamps this;
// AppContext's music-stopped watcher checks it.
let lastTransportActionAtMs = 0;
export function lastDriveTransportActionAtMs(): number {
  return lastTransportActionAtMs;
}

// Tap-to-drive: RootNavigator registers how to land on ActiveDrive
// (it owns navigationRef + session truth). Interruption notices
// carry data.screen = 'ActiveDrive'; body taps and the Open Drive
// action route here. The sticky drive notification's body tap does
// too — opening the app should land on the drive, not wherever the
// stack was left.
// Returns false when no drive is live yet (it is still being
// restored after a cold start): the tap is kept until it is.
let openDriveHandler: (() => boolean) | null = null;
let openDrivePending = false;
export function registerOpenDriveHandler(handler: (() => boolean) | null): void {
  openDriveHandler = handler;
}

export function requestOpenDrive(): void {
  openDrivePending = !(openDriveHandler?.() ?? false);
}

/** Once a drive is live (or known not to be), settle a kept tap. */
export function replayPendingOpenDrive(): void {
  if (!openDrivePending) return;
  openDrivePending = false;
  openDriveHandler?.();
}

/** Body taps and "Open Drive"; the music buttons never navigate. */
export function responseOpensDrive(
  response: Notifications.NotificationResponse | null | undefined
): boolean {
  if (!response) return false;
  const action = response.actionIdentifier;
  if (action === INTERRUPTION_OPEN_ACTION_ID) return true;
  if (
    action === DRIVE_ACTION_PREVIOUS ||
    action === DRIVE_ACTION_TOGGLE ||
    action === DRIVE_ACTION_NEXT
  ) {
    return false;
  }
  const { identifier, content } = response.notification.request;
  const data = content.data as { screen?: unknown } | undefined;
  return data?.screen === 'ActiveDrive' || identifier === DRIVE_NOTIFICATION_ID;
}

let setupDone = false;
let lastPresentedSignature: string | null = null;
// Bumped on dismiss: an update still in flight must not put the
// notification back after the drive ended.
let dismissals = 0;

export async function ensureDriveNotificationSetup(): Promise<void> {
  if (setupDone) return;
  setupDone = true;

  // The sticky drive notification is a persistent control surface,
  // not an alert: it must sit in the shade without ever banner-ing
  // over the driver or making a sound. Interruption notices
  // (data.pdKind, see interruptionNotificationService) are the
  // opposite — they exist to be noticed while backgrounded — so
  // the handler branches on the payload instead of suppressing
  // every notification the app presents.
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      const data = notification.request.content.data as
        | { pdKind?: unknown }
        | undefined;
      if (typeof data?.pdKind === 'string') {
        return {
          shouldShowBanner: true,
          shouldShowList: true,
          shouldPlaySound: (await getNotificationPreferences()).soundEnabled,
          shouldSetBadge: false,
        };
      }
      return {
        shouldShowBanner: false,
        shouldShowList: true,
        shouldPlaySound: false,
        shouldSetBadge: false,
      };
    },
  });

  if (Platform.OS === 'android') {
    await Notifications.setNotificationChannelAsync(DRIVE_NOTIFICATION_CHANNEL_ID, {
      name: 'Active Drive',
      importance: Notifications.AndroidImportance.LOW,
      sound: null,
      enableVibrate: false,
      enableLights: false,
      showBadge: false,
      lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
    }).catch(() => {
      // Best-effort channel creation: default fallback still delivers.
    });
  }

  const musicButtons = (toggleTitle: string) => [
    {
      identifier: DRIVE_ACTION_PREVIOUS,
      buttonTitle: 'Previous',
      options: { opensAppToForeground: false },
    },
    {
      identifier: DRIVE_ACTION_TOGGLE,
      buttonTitle: toggleTitle,
      options: { opensAppToForeground: false },
    },
    {
      identifier: DRIVE_ACTION_NEXT,
      buttonTitle: 'Next',
      options: { opensAppToForeground: false },
    },
  ];
  await Promise.all([
    Notifications.setNotificationCategoryAsync(DRIVE_MUSIC_CATEGORY_ID, musicButtons('Pause')),
    Notifications.setNotificationCategoryAsync(
      DRIVE_MUSIC_PAUSED_CATEGORY_ID,
      musicButtons('Play')
    ),
  ]).catch(() => {
    // Category registration is best-effort: without it the
    // notification still presents, just without action buttons.
  });
}

/**
 * Ask for the system notification permission (drive start). Returns
 * whether notifications may be presented. A denial is silent by
 * design — the location foreground-service notification still proves
 * the drive is running, and the user is never nagged mid-drive.
 */
export async function requestDriveNotificationPermission(): Promise<boolean> {
  try {
    const current = await Notifications.getPermissionsAsync();
    if (current.granted) return true;
    if (!current.canAskAgain) return false;
    const asked = await Notifications.requestPermissionsAsync();
    return asked.granted;
  } catch {
    return false;
  }
}

// What the notification is made of: the music, and the next turn while
// navigating. Either may change on its own.
let lastContent: DriveNotificationContent | null = null;
let navigationLine: string | null = null;

/** The next turn, or null when not navigating. */
export async function setDriveNavigationLine(line: string | null): Promise<void> {
  if (line === navigationLine) return;
  navigationLine = line;
  // Before the drive's own notification exists there is nothing to add to.
  if (lastContent) await showOrUpdateDriveNotification(lastContent);
}

/**
 * Android draws each update on its own thread, in no fixed order: on a
 * busy phone an older one could land last and leave "Play" on a playing
 * song. So look at what is really shown, and post again if it is wrong.
 */
export const CONFIRM_SHOWN_MS = 2500;
let confirmTimer: ReturnType<typeof setTimeout> | null = null;

function confirmShown(
  content: DriveNotificationContent,
  body: string,
  category: string | null
): void {
  if (confirmTimer) clearTimeout(confirmTimer);
  confirmTimer = setTimeout(() => {
    confirmTimer = null;
    void (async () => {
      const all = await Notifications.getPresentedNotificationsAsync();
      const shown = all.find((n) => n.request.identifier === DRIVE_NOTIFICATION_ID)?.request.content;
      if (!shown || lastContent !== content) return;
      const shownCategory = (shown as { categoryIdentifier?: string | null }).categoryIdentifier;
      if (shown.body === body && (shownCategory ?? null) === category) return;
      lastPresentedSignature = null;
      await showOrUpdateDriveNotification(content, true);
    })().catch(() => {});
  }, CONFIRM_SHOWN_MS);
}

export async function showOrUpdateDriveNotification(
  content: DriveNotificationContent,
  isRepair = false
): Promise<void> {
  const startedAt = dismissals;
  lastContent = content;
  try {
    await ensureDriveNotificationSetup();

    // Never present without permission (also covers callers racing
    // the drive-start permission request: they no-op, and the
    // drive-start flow presents once permission lands).
    const perm = await Notifications.getPermissionsAsync();
    if (!perm.granted || startedAt !== dismissals) return;

    // Another update arrived while waiting: that one shows the latest.
    if (lastContent !== content) return;
    const song = content.songTitle
      ? content.songArtist
        ? `${content.songTitle} — ${content.songArtist}`
        : content.songTitle
      : null;
    const body =
      [navigationLine, song].filter(Boolean).join('\n') || 'Session in progress';

    // Dedupe: state mirrors (audio-url resolution, lifecycle updates)
    // can re-fire the update path with identical content; re-presenting
    // the same notification would churn the shade for nothing.
    const signature = `${body}|${content.isPlaying ? 'playing' : 'paused'}`;
    if (signature === lastPresentedSignature) return;
    lastPresentedSignature = signature;
    const category = !song
      ? null
      : content.isPlaying
        ? DRIVE_MUSIC_CATEGORY_ID
        : DRIVE_MUSIC_PAUSED_CATEGORY_ID;

    await Notifications.scheduleNotificationAsync({
      identifier: DRIVE_NOTIFICATION_ID,
      content: {
        title: 'Parallel Drive · Drive running',
        body,
        sticky: true,
        // No song: no music buttons that would do nothing.
        ...(category ? { categoryIdentifier: category } : {}),
        sound: false,
        data: { screen: 'ActiveDrive' },
      },
      trigger: Platform.OS === 'android' ? { channelId: DRIVE_NOTIFICATION_CHANNEL_ID } : null,
    });
    if (startedAt !== dismissals) {
      await Notifications.dismissNotificationAsync(DRIVE_NOTIFICATION_ID);
    } else if (!isRepair) {
      confirmShown(content, body, category);
    }
  } catch {
    // Not shown: identical content must be allowed to try again.
    if (startedAt === dismissals) lastPresentedSignature = null;
    // Best-effort surface: a notification failure must never break
    // the drive or the music.
  }
}

export function dismissDriveNotification(): void {
  dismissals += 1;
  if (confirmTimer) clearTimeout(confirmTimer);
  confirmTimer = null;
  lastContent = null;
  navigationLine = null;
  lastPresentedSignature = null;
  Notifications.dismissNotificationAsync(DRIVE_NOTIFICATION_ID).catch(() => {});
  Notifications.cancelScheduledNotificationAsync(DRIVE_NOTIFICATION_ID).catch(() => {});
}

/**
 * The single response listener for the drive notification. Registered
 * once from AppContext for the provider's lifetime. Action buttons
 * route to the Music tab's registered transport handlers; a tap on
 * the notification body uses the default action, which simply opens
 * the app — nothing to handle here.
 */
export function registerDriveNotificationResponseListener(): Notifications.Subscription {
  return Notifications.addNotificationResponseReceivedListener((response) => {
    try {
      switch (response.actionIdentifier) {
        case DRIVE_ACTION_TOGGLE:
          lastTransportActionAtMs = Date.now();
          transportHandlers?.togglePlayPause();
          break;
        case DRIVE_ACTION_NEXT:
          lastTransportActionAtMs = Date.now();
          transportHandlers?.next();
          break;
        case DRIVE_ACTION_PREVIOUS:
          lastTransportActionAtMs = Date.now();
          transportHandlers?.previous();
          break;
        default:
          // The OS brings the app forward; land on the drive screen.
          if (responseOpensDrive(response)) requestOpenDrive();
          break;
      }
    } catch {
      // A stale handler (tab unmounted mid-tap) must never crash the
      // listener; the next drive re-registers everything.
    }
  });
}
