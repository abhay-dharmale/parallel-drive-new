/**
 * AboutModal.tsx — what Parallel Drive is, which version this
 * is, and where its public pages live. Opened from Home (there
 * is no settings/profile screen; Home's footer is where Privacy
 * already lives).
 */
import React from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Modal,
  Linking,
} from 'react-native';
import Constants from 'expo-constants';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { PRIVACY_URL, TERMS_URL, WEBSITE_URL } from '../utils/appLinks';
import AppIcon, { IconName } from './AppIcon';

interface AboutModalProps {
  visible: boolean;
  onClose: () => void;
}

const LINKS: { label: string; url: string; icon: IconName }[] = [
  { label: 'Privacy', url: PRIVACY_URL, icon: 'privacy' },
  { label: 'Terms', url: TERMS_URL, icon: 'info' },
  // Website is not public yet: this opens the GitHub repo.
  { label: 'Website / GitHub', url: WEBSITE_URL, icon: 'link' },
];

export default function AboutModal({
  visible,
  onClose,
}: AboutModalProps): React.ReactElement | null {
  const { colors, isDark } = useTheme();
  const version = Constants.expoConfig?.version;

  if (!visible) return null;

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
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
          <View style={styles.header}>
            <Text style={[styles.title, { color: colors.onSurface }]}>
              About Parallel Drive
            </Text>
            <TouchableOpacity
              onPress={onClose}
              style={styles.closeBtn}
              hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
              accessibilityRole="button"
              accessibilityLabel="Close About"
            >
              <AppIcon name="close" size={18} color={colors.outline} />
            </TouchableOpacity>
          </View>

          <Text style={[styles.body, { color: colors.onSurfaceVariant }]}>
            Drive together, stay private. Parallel Drive lets up to five
            drivers share one live drive — see how far apart you are and
            which way to go, meet up, and listen to the same music —
            with exact location shared only inside your drive group and
            deleted when the drive ends.
          </Text>

          {version ? (
            <Text style={[styles.version, { color: colors.onSurfaceVariant }]}>
              Version {version}
            </Text>
          ) : null}

          <View style={styles.links}>
            {LINKS.map((link) => (
              <TouchableOpacity
                key={link.label}
                style={[
                  styles.linkRow,
                  {
                    backgroundColor: isDark
                      ? colors.surfaceContainer
                      : colors.surfaceContainerLow,
                    borderColor: colors.outlineVariant,
                  },
                ]}
                onPress={() => Linking.openURL(link.url).catch(() => {})}
                activeOpacity={0.8}
                accessibilityRole="link"
                accessibilityLabel={`Open ${link.label}`}
              >
                <AppIcon name={link.icon} size={18} color={colors.primary} />
                <Text style={[styles.linkText, { color: colors.onSurface }]}>
                  {link.label}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    justifyContent: 'center',
    padding: Spacing.md,
  },
  card: {
    borderRadius: BorderRadius.xl,
    padding: Spacing.lg,
    borderWidth: 1,
    ...Shadows.ambient,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: Spacing.sm,
  },
  title: {
    ...Typography.titleMedium,
    fontWeight: '700',
    flex: 1,
  },
  closeBtn: {
    padding: Spacing.xs,
  },
  body: {
    ...Typography.bodySmall,
    lineHeight: 19,
    marginBottom: Spacing.sm,
  },
  version: {
    ...Typography.bodySmall,
    marginBottom: Spacing.md,
  },
  links: {
    gap: Spacing.sm,
  },
  linkRow: {
    minHeight: 48,
    borderRadius: BorderRadius.md,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
    paddingHorizontal: Spacing.md,
  },
  linkText: {
    ...Typography.labelLarge,
    fontWeight: '600',
  },
});
