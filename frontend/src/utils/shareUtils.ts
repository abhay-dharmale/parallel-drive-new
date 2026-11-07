/**
 * shareUtils.ts
 *
 * Dedicated sharing helper for Parallel Drive session invitations.
 * Uses native React Native Share sheet (SMS, WhatsApp, email, etc.)
 *
 * Guarantees:
 * - Clean custom scheme link: paralleldrive://join?code=ABC123
 * - Fallback human-readable code
 * - Zero leakage of credentials, tokens, database IDs, or GPS locations
 * - Graceful dismissal without app errors
 */
import { Share, Platform } from 'react-native';

export interface ShareInviteOptions {
  code: string;
  senderName?: string;
}

export async function shareSessionInvite({
  code,
  senderName,
}: ShareInviteOptions): Promise<{ success: boolean; dismissed?: boolean }> {
  if (!code || code.trim().length !== 6) {
    return { success: false };
  }

  const cleanCode = code.trim().toUpperCase();
  const inviteUrl = `paralleldrive://join?code=${cleanCode}`;
  const senderPrefix = senderName ? `${senderName} invited you to a drive` : 'Join my live drive';

  const message = `${senderPrefix} on Parallel Drive!

Tap link to join: ${inviteUrl}
Or enter Drive Code: ${cleanCode}

(Private driving companion: distance and music sync without sharing exact GPS coordinates)`;

  try {
    const result = await Share.share(
      {
        message,
        url: Platform.OS === 'ios' ? inviteUrl : undefined,
        title: 'Join Parallel Drive',
      },
      {
        dialogTitle: 'Invite Driving Partner',
        subject: 'Join my drive on Parallel Drive',
      }
    );

    if (result.action === Share.sharedAction) {
      return { success: true };
    } else if (result.action === Share.dismissedAction) {
      return { success: true, dismissed: true };
    }
    return { success: true };
  } catch (err) {
    console.warn('[shareUtils] shareSessionInvite dismissed or failed:', (err as Error)?.message);
    return { success: false };
  }
}

