import React from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  Modal,
} from 'react-native';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import AppIcon from './AppIcon';

// v2: honest routing-server disclosure (audit F2) — bump forces re-acknowledgement.
// v3: group drives — exact live location is shared with everyone in
// the drive (up to 5 people), stated plainly; bump re-acknowledges.
// v4: re-acknowledgement bump (2026-12-30 decisions follow-up) —
// everyone sees the current disclosure again before driving.
export const PRIVACY_TERMS_VERSION = 'v4';
export const PRIVACY_STORAGE_KEY = `@parallel_drive_privacy_acknowledged_${PRIVACY_TERMS_VERSION}`;

interface PrivacyDisclosureModalProps {
  visible: boolean;
  onAcknowledge: () => void;
}

export default function PrivacyDisclosureModal({
  visible,
  onAcknowledge,
}: PrivacyDisclosureModalProps): React.ReactElement | null {
  const { colors, isDark } = useTheme();

  if (!visible) return null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      // Back closes nothing: only the button below is consent.
      onRequestClose={() => {}}
    >
      <View style={styles.backdrop}>
        <View
          style={[
            styles.card,
            {
              backgroundColor: isDark
                ? colors.surfaceContainerHigh
                : colors.surface,
              borderColor: colors.divider,
            },
          ]}
        >
          {/* Header */}
          <View style={styles.header}>
            <AppIcon name="privacy" size={32} color={colors.primary} style={{ marginBottom: Spacing.sm }} />
            <View
              style={[
                styles.badgePill,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainerHighest
                    : colors.surfaceContainer,
                },
              ]}
            >
              <Text style={[styles.badgeText, { color: colors.primary }]}>
                YOUR GROUP SEES YOUR LOCATION
              </Text>
            </View>
            <Text style={[styles.title, { color: colors.onSurface }]}>
              Privacy & Data Disclosure
            </Text>
            <Text style={[styles.version, { color: colors.onSurfaceVariant }]}>
              Version {PRIVACY_TERMS_VERSION.toUpperCase()}
            </Text>
          </View>

          {/* Scrollable Terms */}
          <ScrollView
            style={styles.scroll}
            contentContainerStyle={styles.scrollContent}
            showsVerticalScrollIndicator={true}
          >
            <Text style={[styles.intro, { color: colors.onSurfaceVariant }]}>
              Parallel Drive is built with a privacy-first foundation. Here is an honest,
              plain-language disclosure of exactly how your data is handled while using this app:
            </Text>

            <View style={styles.section}>
              <Text style={[styles.sectionTitle, { color: colors.primary }]}>
                1. Live Location & Proximity
              </Text>
              <Text style={[styles.sectionBody, { color: colors.onSurface }]}>
                • Everyone in your drive can see your exact live location while the drive is active — in a group drive that is up to four other people. The app shows distance and direction, but every member's phone receives your exact position so the map, meet and proximity features work. Only share your drive code with people you trust; the host can lock joins or change the code at any time.
                {'\n'}• Your location records are deleted when the session ends or when you leave; there is no location history.
                {'\n'}• Route calculation is explained in the next section.
              </Text>
            </View>

            <View style={styles.section}>
              <Text style={[styles.sectionTitle, { color: colors.primary }]}>
                2. Destinations & Navigation Routing
              </Text>
              <Text style={[styles.sectionBody, { color: colors.onSurface }]}>
                • Destinations you set are shared with everyone in the drive.
                {'\n'}• To calculate a driving route, coordinates are sent to public routing servers (OSRM and Valhalla, run by the OpenStreetMap community). For your own routes, your exact location is sent — that is how the route starts where you are.
                {'\n'}• Another driver's location is treated more carefully with routing servers: only an approximate position (rounded to about a 100-metre grid) is sent, only to one routing server, and only when you tap to view their route or navigate to meet them. The same applies to your approximate position on their phone.
                {'\n'}• Destination search sends what you type, plus your rough area (rounded to about 1 km), to Photon (komoot) or Nominatim (OpenStreetMap), so nearby places rank first. Your exact location is never sent for a search.
                {'\n'}• Map tiles come from OpenFreeMap/OpenStreetMap servers, which see which map area you are viewing, like any map app.
              </Text>
            </View>

            <View style={styles.section}>
              <Text style={[styles.sectionTitle, { color: colors.primary }]}>
                3. Ephemeral Vibes & Quick Messages
              </Text>
              <Text style={[styles.sectionBody, { color: colors.onSurface }]}>
                • Driving vibes, emojis, and short quick messages are transient.
                {'\n'}• They are delivered directly via live broadcast and are never saved into any persistent chat history or database.
              </Text>
            </View>

            <View style={styles.section}>
              <Text style={[styles.sectionTitle, { color: colors.primary }]}>
                4. Synchronized Music Playback
              </Text>
              <Text style={[styles.sectionBody, { color: colors.onSurface }]}>
                • Music searches and playback use Audius, YouTube or Spotify, whichever you pick. If a search service is unavailable, the search text may go to Apple&apos;s iTunes search.
                {'\n'}• We do not track or store your personal music listening history.
                {'\n'}• Payments happen on Razorpay&apos;s page. We keep the order, plan, amount and dates, never your card or UPI details.
              </Text>
            </View>

            <View style={styles.section}>
              <Text style={[styles.sectionTitle, { color: colors.primary }]}>
                5. Strict Session Lifetime & Automated Cleanup
              </Text>
              <Text style={[styles.sectionBody, { color: colors.onSurface }]}>
                • Waiting sessions automatically expire after 2 hours if unattended.
                {'\n'}• Active sessions require periodic continuation every 6 hours and have an absolute hard limit of 24 hours.
                {'\n'}• Ending a session immediately deletes all stored location rows on the server.
                {'\n'}• A device that was temporarily offline automatically reconciles and purges session data upon reconnecting.
              </Text>
            </View>
          </ScrollView>

          {/* Acknowledge Button */}
          <TouchableOpacity
            style={[styles.acknowledgeBtn, { backgroundColor: colors.cobaltFill, flexDirection: 'row', alignItems: 'center', justifyContent: 'center' }]}
            onPress={onAcknowledge}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel="I Understand and Agree"
          >
            <AppIcon name="confirm" size={18} color={colors.onPrimary} style={{ marginRight: 8 }} />
            <Text style={[styles.acknowledgeText, { color: colors.onPrimary }]}>
              I Understand & Agree
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.65)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: Spacing.md,
  },
  card: {
    width: '100%',
    maxHeight: '88%',
    borderRadius: BorderRadius.xl,
    padding: Spacing.lg,
    borderWidth: 1,
    ...Shadows.ambient,
  },
  header: {
    alignItems: 'center',
    marginBottom: Spacing.sm,
  },
  badgePill: {
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.xs,
    borderRadius: BorderRadius.full,
    marginBottom: Spacing.xs,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.8,
  },
  title: {
    ...Typography.titleLarge,
    fontWeight: '700',
    textAlign: 'center',
  },
  version: {
    ...Typography.bodySmall,
    marginTop: 2,
  },
  scroll: {
    flexShrink: 1,
    marginVertical: Spacing.sm,
  },
  scrollContent: {
    paddingBottom: 48,
  },
  intro: {
    ...Typography.bodySmall,
    lineHeight: 19,
    marginBottom: Spacing.md,
  },
  section: {
    marginBottom: Spacing.md,
  },
  sectionTitle: {
    ...Typography.labelLarge,
    fontWeight: '700',
    marginBottom: 2,
  },
  sectionBody: {
    ...Typography.bodySmall,
    lineHeight: 18,
  },
  acknowledgeBtn: {
    minHeight: 48,
    borderRadius: BorderRadius.md,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: Spacing.md,
    marginTop: Spacing.xs,
    ...Shadows.subtle,
  },
  acknowledgeText: {
    ...Typography.labelLarge,
    fontWeight: '700',
  },
});
