/**
 * interruptionNotificationService.ts — platform presentation for
 * drive interruption notifications (policy lives in
 * interruptionNotifications.ts, pure and unit-tested).
 *
 * Local notifications only (expo-notifications): no push server, no
 * extra network. They can only fire while this process is alive —
 * which during a drive it is, held by the location foreground
 * service — so they cover "app minimised/screen off for hours", not
 * "app force-stopped" (nothing local can; see
 * docs/background-drive-notifications.md for the honest limits).
 *
 * Tap opens the drive: every notice carries data.screen =
 * 'ActiveDrive' and the 'drive-open' category; the response
 * listener in driveNotificationService routes body taps and the
 * Open action to the handler RootNavigator registers.
 */

import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import {
  INTERRUPTION_CATEGORY_ID,
  INTERRUPTION_CHANNELS,
  INTERRUPTION_OPEN_ACTION_ID,
  interruptionIdentifier,
  type InterruptionKind,
  type InterruptionNotice,
} from './interruptionNotifications';
import {
  getNotificationPreferences,
  type NotificationCategory,
} from './notificationSettingsService';

// Which in-app setting governs each notice (Settings > Notifications).
const KIND_CATEGORY: Record<InterruptionKind, NotificationCategory> = {
  partner_quiet: 'session',
  partner_recovered: 'session',
  participant_joined: 'session',
  participant_left: 'session',
  partner_ended: 'session',
  sync_lost: 'network',
  sync_recovered: 'network',
  destination_changed: 'route',
  route_changed: 'route',
  vibe_message: 'vibe',
  music_stopped: 'music',
  lease_expiring: 'session',
};
/** Shown whatever the category switches say, as in the app. */
const ALWAYS_SHOWN: InterruptionKind = 'partner_ended';

// Shows and dismissals run in the order they were asked for: showing
// takes several native calls, and a dismissal used to overtake it,
// leaving "went quiet" up after the driver was back.
let shadeQueue: Promise<unknown> = Promise.resolve();
const STEP_LIMIT_MS = 5_000;
function inOrder(step: () => Promise<unknown>): Promise<void> {
  const run = shadeQueue.then(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      step().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STEP_LIMIT_MS);
      }),
    ]);
    clearTimeout(timer);
  });
  shadeQueue = run;
  return run;
}

/**
 * Android fixes a channel's sound and vibration when it is created,
 * so switching them off needs a channel of its own (made on first
 * use). The default channels keep their ids and settings.
 */
async function channelForPreferences(
  channelId: string,
  prefs: { soundEnabled: boolean; vibrationEnabled: boolean }
): Promise<string> {
  const { soundEnabled, vibrationEnabled } = prefs;
  if (soundEnabled && vibrationEnabled) return channelId;
  const off = [!soundEnabled && 'sound', !vibrationEnabled && 'vibration'].filter(Boolean);
  const id = `${channelId}-no-${off.join('-')}`;
  const alerts = channelId === INTERRUPTION_CHANNELS.alerts;
  await Notifications.setNotificationChannelAsync(id, {
    name: `${alerts ? 'Drive Alerts' : 'Drive Updates'} (no ${off.join(' or ')})`,
    importance: alerts
      ? Notifications.AndroidImportance.HIGH
      : Notifications.AndroidImportance.DEFAULT,
    sound: soundEnabled ? 'default' : null,
    enableVibrate: vibrationEnabled,
    showBadge: false,
    lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
  });
  return id;
}

let setupDone = false;

export async function ensureInterruptionNotificationSetup(): Promise<void> {
  if (setupDone) return;
  try {
    if (Platform.OS === 'android') {
      // Alerts: member quiet (individual or aggregated) / sync
      // lost / drive ended / music stopped — worth a heads-up
      // banner + sound while driving.
      await Notifications.setNotificationChannelAsync(
        INTERRUPTION_CHANNELS.alerts,
        {
          name: 'Drive Alerts',
          importance: Notifications.AndroidImportance.HIGH,
          sound: 'default',
          enableVibrate: true,
          showBadge: false,
          lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
        }
      );
      // Updates: joined/left, destination/route, vibe, recovery —
      // visible in the shade and on the lock screen without
      // interrupting.
      await Notifications.setNotificationChannelAsync(
        INTERRUPTION_CHANNELS.updates,
        {
          name: 'Drive Updates',
          importance: Notifications.AndroidImportance.DEFAULT,
          sound: 'default',
          enableVibrate: true,
          showBadge: false,
          lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
        }
      );
    }
    await Notifications.setNotificationCategoryAsync(INTERRUPTION_CATEGORY_ID, [
      {
        identifier: INTERRUPTION_OPEN_ACTION_ID,
        buttonTitle: 'Open Drive',
        options: { opensAppToForeground: true },
      },
    ]);
    setupDone = true;
  } catch {
    // Best-effort: default channel/category still delivers. Not
    // marked done, so the next notice tries again.
  }
}

/**
 * Present one policy-approved notice. Notices the new one
 * supersedes (recovery over its quiet alert, the quiet aggregate
 * over the individual alerts it collapses) are dismissed first —
 * the caller (AppContext) does that via dismissIdentifiers so the
 * ordering is explicit at the call site. Permission was requested at
 * drive start (requestDriveNotificationPermission); a denial means
 * silent no-op here — the user is never re-nagged mid-drive, and
 * in-app state still shows everything on return.
 */
export async function presentInterruptionNotice(
  notice: InterruptionNotice | null
): Promise<void> {
  if (!notice) return;
  await inOrder(() => showNotice(notice));
}

async function showNotice(notice: InterruptionNotice): Promise<void> {
  try {
    const prefs = await getNotificationPreferences();
    if (notice.kind !== ALWAYS_SHOWN && !prefs.categories[KIND_CATEGORY[notice.kind]]) {
      return;
    }
    await ensureInterruptionNotificationSetup();
    const perm = await Notifications.getPermissionsAsync();
    if (!perm.granted) return;
    const channelId =
      Platform.OS === 'android'
        ? await channelForPreferences(notice.channelId, prefs)
        : null;
    await Notifications.scheduleNotificationAsync({
      // Stable identifier (per participant for per-driver kinds):
      // a newer notice from the same driver replaces their older
      // one instead of stacking, while other drivers' notices
      // coexist in the shade.
      identifier: notice.identifier,
      content: {
        title: notice.title,
        body: notice.body,
        sound: prefs.soundEnabled ? 'default' : false,
        categoryIdentifier: INTERRUPTION_CATEGORY_ID,
        data: {
          pdKind: notice.kind,
          screen: 'ActiveDrive',
          ...(notice.participantId
            ? { participantId: notice.participantId }
            : null),
        },
      },
      trigger:
        channelId ? { channelId } : null,
    });
  } catch {
    // A notification failure must never break the drive.
  }
}

/** Dismiss one notice by kind (+ driver for per-participant kinds). */
export function dismissInterruptionNotice(
  kind: InterruptionKind | string,
  participantId?: string | null
): void {
  dismissInterruptionIdentifier(
    interruptionIdentifier(kind as InterruptionKind, participantId)
  );
}

/** Dismiss one notice by its exact shade identifier. */
export function dismissInterruptionIdentifier(identifier: string): void {
  void inOrder(() => Notifications.dismissNotificationAsync(identifier));
}

const LEGACY_INTERRUPTION_KINDS: InterruptionKind[] = [
  'partner_quiet',
  'partner_recovered',
  'participant_joined',
  'participant_left',
  'sync_lost',
  'sync_recovered',
  'destination_changed',
  'route_changed',
  'partner_ended',
  'vibe_message',
  'music_stopped',
  'lease_expiring',
];

/** Dismiss every interruption notice. Called at drive START to clear
 *  a previous drive's leftovers — never at drive end, where the
 *  partner_ended notice is exactly what the user must still see.
 *  Per-participant identifiers carry driver ids this process may
 *  not know (previous drive, previous process), so sweep the
 *  presented list by prefix and also dismiss the known legacy
 *  identifiers directly. */
export function dismissInterruptionNotices(): void {
  for (const kind of LEGACY_INTERRUPTION_KINDS) dismissInterruptionNotice(kind);
  void inOrder(async () => {
    const presented = await Notifications.getPresentedNotificationsAsync();
    await Promise.all(
      presented
        .map((notification) => notification.request.identifier)
        .filter((identifier) => identifier.startsWith('pd-interruption-'))
        .map((identifier) =>
          Notifications.dismissNotificationAsync(identifier).catch(() => {})
        )
    );
  });
}
