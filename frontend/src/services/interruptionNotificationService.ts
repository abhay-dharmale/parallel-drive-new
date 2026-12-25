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
  type InterruptionNotice,
} from './interruptionNotifications';

let setupDone = false;

export async function ensureInterruptionNotificationSetup(): Promise<void> {
  if (setupDone) return;
  setupDone = true;
  try {
    if (Platform.OS === 'android') {
      // Alerts: partner quiet / sync lost / drive ended / music
      // stopped — worth a heads-up banner + sound while driving.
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
      // Updates: destination/route/vibe/recovery — visible in the
      // shade and on the lock screen without interrupting.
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
  } catch {
    // Best-effort: default channel/category still delivers.
  }
}

/**
 * Present one policy-approved notice. Permission was requested at
 * drive start (requestDriveNotificationPermission); a denial means
 * silent no-op here — the user is never re-nagged mid-drive, and
 * in-app state still shows everything on return.
 */
export async function presentInterruptionNotice(
  notice: InterruptionNotice | null
): Promise<void> {
  if (!notice) return;
  try {
    await ensureInterruptionNotificationSetup();
    const perm = await Notifications.getPermissionsAsync();
    if (!perm.granted) return;
    await Notifications.scheduleNotificationAsync({
      // Stable per-kind identifier: a newer notice of the same kind
      // replaces the older one instead of stacking in the shade.
      identifier: notice.identifier,
      content: {
        title: notice.title,
        body: notice.body,
        sound: 'default',
        categoryIdentifier: INTERRUPTION_CATEGORY_ID,
        data: { pdKind: notice.kind, screen: 'ActiveDrive' },
      },
      trigger:
        Platform.OS === 'android' ? { channelId: notice.channelId } : null,
    });
  } catch {
    // A notification failure must never break the drive.
  }
}

/** Dismiss one notice by kind (recovery supersedes its alert). */
export function dismissInterruptionNotice(kind: string): void {
  Notifications.dismissNotificationAsync(`pd-interruption-${kind}`).catch(
    () => {}
  );
}

/** Dismiss every interruption notice. Called at drive START to clear
 *  a previous drive's leftovers — never at drive end, where the
 *  partner_ended notice is exactly what the user must still see. */
export function dismissInterruptionNotices(): void {
  const kinds = [
    'partner_quiet',
    'partner_recovered',
    'sync_lost',
    'sync_recovered',
    'destination_changed',
    'route_changed',
    'partner_ended',
    'vibe_message',
    'music_stopped',
  ];
  for (const kind of kinds) {
    Notifications.dismissNotificationAsync(`pd-interruption-${kind}`).catch(
      () => {}
    );
  }
}
