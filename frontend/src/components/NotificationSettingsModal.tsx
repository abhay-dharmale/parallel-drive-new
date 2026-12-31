/**
 * NotificationSettingsModal.tsx
 *
 * Centralized settings sheet for notification sound, vibration, haptic strength presets,
 * and per-category alert preferences.
 */
import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Modal,
  TouchableOpacity,
  Switch,
  ScrollView,
  Platform,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import {
  getNotificationPreferences,
  saveNotificationPreferences,
  triggerHaptic,
  NotificationPreferences,
  VibrationStrength,
  NotificationCategory,
  DEFAULT_NOTIFICATION_PREFERENCES,
} from '../services/notificationSettingsService';
import { playVibeSound } from '../services/soundService';
import { useNotification } from '../context/NotificationContext';
import AppIcon from './AppIcon';

interface Props {
  visible: boolean;
  onClose: () => void;
}

export default function NotificationSettingsModal({
  visible,
  onClose,
}: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const insets = useSafeAreaInsets();
  const { notify } = useNotification();

  const [prefs, setPrefs] = useState<NotificationPreferences>(
    DEFAULT_NOTIFICATION_PREFERENCES
  );
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (visible) {
      setLoading(true);
      getNotificationPreferences().then((p) => {
        setPrefs(p);
        setLoading(false);
      });
    }
  }, [visible]);

  // Optimistic preference update with background persistence and automatic rollback
  const updatePreference = useCallback(
    async <K extends keyof NotificationPreferences>(key: K, value: NotificationPreferences[K]) => {
      const snapshot = prefs;
      setPrefs((prev) => ({ ...prev, [key]: value }));

      try {
        await saveNotificationPreferences({ ...snapshot, [key]: value });
      } catch (err) {
        setPrefs(snapshot);
        notify({
          id: `pref-err-${Date.now()}`,
          type: 'network',
          priority: 'high',
          title: 'Setting Not Saved',
          message: 'Failed to update preferences. Reverted to previous state.',
          duration: 3500,
        });
      }
    },
    [prefs, notify]
  );

  // Optimistic category toggle with background persistence and automatic rollback
  const toggleCategory = useCallback(
    async (cat: NotificationCategory, val: boolean) => {
      const snapshot = prefs;
      setPrefs((prev) => ({
        ...prev,
        categories: {
          ...prev.categories,
          [cat]: val,
        },
      }));

      try {
        await saveNotificationPreferences({
          ...snapshot,
          categories: {
            ...snapshot.categories,
            [cat]: val,
          },
        });
      } catch (err) {
        setPrefs(snapshot);
        notify({
          id: `pref-cat-err-${Date.now()}`,
          type: 'network',
          priority: 'high',
          title: 'Setting Not Saved',
          message: 'Failed to update category alert. Reverted to previous state.',
          duration: 3500,
        });
      }
    },
    [prefs, notify]
  );

  const handleTestHaptic = useCallback(
    (strength: VibrationStrength) => {
      updatePreference('vibrationStrength', strength);
      triggerHaptic(strength, true).catch(() => {});
    },
    [updatePreference]
  );

  const handleTestSound = useCallback(() => {
    playVibeSound('friendly').catch(() => {});
  }, []);

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <View style={styles.backdrop}>
        <View
          style={[
            styles.container,
            {
              backgroundColor: isDark
                ? colors.surfaceContainerLow
                : colors.surfaceContainerLowest,
              borderColor: colors.divider,
              paddingBottom: Math.max(insets.bottom + 16, Spacing.lg),
            },
          ]}
        >
          {/* Header */}
          <View style={styles.header}>
            <View>
              <Text style={[styles.title, { color: colors.onSurface }]}>
                Notification Preferences
              </Text>
              <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
                Audio cues, haptic strength & category filters
              </Text>
            </View>
            <TouchableOpacity
              onPress={onClose}
              style={[
                styles.closeBtn,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainer
                    : colors.surfaceContainerHigh,
                },
              ]}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
              accessibilityRole="button"
              accessibilityLabel="Close notification settings"
            >
              <AppIcon name="close" size={18} color={colors.onSurface} />
            </TouchableOpacity>
          </View>

          <ScrollView
            showsVerticalScrollIndicator={false}
            contentContainerStyle={styles.scrollContent}
          >
            {/* Global Controls */}
            <Text style={[styles.sectionTitle, { color: colors.primary }]}>
              GLOBAL CONTROLS
            </Text>

            <View
              style={[
                styles.settingRow,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainer
                    : colors.surfaceContainerLow,
                },
              ]}
            >
              <View style={styles.settingInfo}>
                <Text style={[styles.settingLabel, { color: colors.onSurface }]}>
                  In-App Banners
                </Text>
                <Text style={[styles.settingDesc, { color: colors.onSurfaceVariant }]}>
                  Show notification cards at the top of the drive screen
                </Text>
              </View>
              <Switch
                value={prefs.inAppNotificationsEnabled}
                onValueChange={(val) => updatePreference('inAppNotificationsEnabled', val)}
                trackColor={{ false: colors.outlineVariant, true: colors.primary }}
                thumbColor="#FFFFFF"
              />
            </View>

            <View
              style={[
                styles.settingRow,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainer
                    : colors.surfaceContainerLow,
                },
              ]}
            >
              <View style={styles.settingInfo}>
                <Text style={[styles.settingLabel, { color: colors.onSurface }]}>
                  Notification Sounds
                </Text>
                <Text style={[styles.settingDesc, { color: colors.onSurfaceVariant }]}>
                  Short, non-startling audio cues for road alerts
                </Text>
              </View>
              <View style={styles.rowRight}>
                {prefs.soundEnabled && (
                  <TouchableOpacity
                    onPress={handleTestSound}
                    style={[styles.testBtn, { borderColor: colors.primary }]}
                    accessibilityRole="button"
                    accessibilityLabel="Test notification sound"
                  >
                    <Text style={[styles.testBtnText, { color: colors.primary }]}>
                      Play Cue
                    </Text>
                  </TouchableOpacity>
                )}
                <Switch
                  value={prefs.soundEnabled}
                  onValueChange={(val) => updatePreference('soundEnabled', val)}
                  trackColor={{ false: colors.outlineVariant, true: colors.primary }}
                  thumbColor="#FFFFFF"
                />
              </View>
            </View>

            <View
              style={[
                styles.settingRow,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainer
                    : colors.surfaceContainerLow,
                },
              ]}
            >
              <View style={styles.settingInfo}>
                <Text style={[styles.settingLabel, { color: colors.onSurface }]}>
                  Haptic Vibration
                </Text>
                <Text style={[styles.settingDesc, { color: colors.onSurfaceVariant }]}>
                  Tactile feedback on partner & route events
                </Text>
              </View>
              <Switch
                value={prefs.vibrationEnabled}
                onValueChange={(val) => updatePreference('vibrationEnabled', val)}
                trackColor={{ false: colors.outlineVariant, true: colors.primary }}
                thumbColor="#FFFFFF"
              />
            </View>

            {/* Vibration Strength Preset */}
            {prefs.vibrationEnabled && (
              <View style={styles.strengthBlock}>
                <Text style={[styles.subLabel, { color: colors.onSurfaceVariant }]}>
                  Vibration Strength Preset
                </Text>
                <View style={styles.presetRow}>
                  {(['light', 'medium', 'strong'] as VibrationStrength[]).map((st) => {
                    const isSelected = prefs.vibrationStrength === st;
                    return (
                      <TouchableOpacity
                        key={st}
                        onPress={() => handleTestHaptic(st)}
                        style={[
                          styles.presetBtn,
                          {
                            backgroundColor: isSelected
                              ? colors.primary
                              : isDark
                              ? colors.surfaceContainer
                              : colors.surfaceContainerHigh,
                          },
                        ]}
                        activeOpacity={0.8}
                        accessibilityRole="button"
                        accessibilityLabel={`Vibration strength ${st}`}
                      >
                        <Text
                          style={[
                            styles.presetText,
                            {
                              color: isSelected ? colors.onPrimary : colors.onSurface,
                              fontWeight: isSelected ? '700' : '500',
                            },
                          ]}
                        >
                          {st.toUpperCase()}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </View>
            )}

            {/* Event Categories */}
            <Text style={[styles.sectionTitle, { color: colors.primary, marginTop: Spacing.lg }]}>
              NOTIFICATION CATEGORIES
            </Text>

            <View
              style={[
                styles.categoryCard,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainer
                    : colors.surfaceContainerLow,
                },
              ]}
            >
              <View style={styles.categoryRow}>
                <View style={styles.catInfo}>
                  <Text style={[styles.catName, { color: colors.onSurface }]}>
                    Session & Partner
                  </Text>
                  <Text style={[styles.catDesc, { color: colors.onSurfaceVariant }]}>
                    Partner connect/disconnect and session leases
                  </Text>
                </View>
                <Switch
                  value={prefs.categories.session}
                  onValueChange={(v) => toggleCategory('session', v)}
                  trackColor={{ false: colors.outlineVariant, true: colors.primary }}
                  thumbColor="#FFFFFF"
                />
              </View>

              <View style={styles.divider} />

              <View style={styles.categoryRow}>
                <View style={styles.catInfo}>
                  <Text style={[styles.catName, { color: colors.onSurface }]}>
                    Route Changes
                  </Text>
                  <Text style={[styles.catDesc, { color: colors.onSurfaceVariant }]}>
                    Alternative route proposals & decisions
                  </Text>
                </View>
                <Switch
                  value={prefs.categories.route}
                  onValueChange={(v) => toggleCategory('route', v)}
                  trackColor={{ false: colors.outlineVariant, true: colors.primary }}
                  thumbColor="#FFFFFF"
                />
              </View>

              <View style={styles.divider} />

              <View style={styles.categoryRow}>
                <View style={styles.catInfo}>
                  <Text style={[styles.catName, { color: colors.onSurface }]}>
                    Music Sync
                  </Text>
                  <Text style={[styles.catDesc, { color: colors.onSurfaceVariant }]}>
                    Track synchronization and partner track starts
                  </Text>
                </View>
                <Switch
                  value={prefs.categories.music}
                  onValueChange={(v) => toggleCategory('music', v)}
                  trackColor={{ false: colors.outlineVariant, true: colors.primary }}
                  thumbColor="#FFFFFF"
                />
              </View>

              <View style={styles.divider} />

              <View style={styles.categoryRow}>
                <View style={styles.catInfo}>
                  <Text style={[styles.catName, { color: colors.onSurface }]}>
                    Vibes & Messages
                  </Text>
                  <Text style={[styles.catDesc, { color: colors.onSurfaceVariant }]}>
                    Quick emojis and quick chat pings
                  </Text>
                </View>
                <Switch
                  value={prefs.categories.vibe}
                  onValueChange={(v) => toggleCategory('vibe', v)}
                  trackColor={{ false: colors.outlineVariant, true: colors.primary }}
                  thumbColor="#FFFFFF"
                />
              </View>

              <View style={styles.divider} />

              <View style={styles.categoryRow}>
                <View style={styles.catInfo}>
                  <Text style={[styles.catName, { color: colors.onSurface }]}>
                    Network & Connectivity
                  </Text>
                  <Text style={[styles.catDesc, { color: colors.onSurfaceVariant }]}>
                    Live channel reconnection alerts
                  </Text>
                </View>
                <Switch
                  value={prefs.categories.network}
                  onValueChange={(v) => toggleCategory('network', v)}
                  trackColor={{ false: colors.outlineVariant, true: colors.primary }}
                  thumbColor="#FFFFFF"
                />
              </View>
            </View>
          </ScrollView>

          {/* Bottom Done button */}
          <TouchableOpacity
            onPress={onClose}
            style={[
              styles.doneBtn,
              {
                backgroundColor: colors.cobaltFill,
                marginBottom: Math.max(insets.bottom, Spacing.md),
              },
            ]}
            activeOpacity={0.85}
            accessibilityRole="button"
            accessibilityLabel="Done saving notification preferences"
          >
            <Text style={[styles.doneBtnText, { color: colors.onPrimary }]}>Done</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.55)',
    justifyContent: 'flex-end',
  },
  container: {
    borderTopLeftRadius: BorderRadius.xl,
    borderTopRightRadius: BorderRadius.xl,
    borderTopWidth: 1,
    maxHeight: '85%',
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.lg,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: Spacing.md,
  },
  title: {
    ...Typography.titleLg,
    fontSize: 20,
    fontWeight: '700',
  },
  subtitle: {
    ...Typography.bodySm,
    marginTop: 2,
  },
  closeBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    justifyContent: 'center',
    alignItems: 'center',
  },
  closeIcon: {
    fontSize: 16,
    fontWeight: '600',
  },
  scrollContent: {
    paddingBottom: Spacing.lg,
  },
  sectionTitle: {
    ...Typography.labelSm,
    fontWeight: '700',
    letterSpacing: 1.2,
    marginBottom: Spacing.xs,
  },
  settingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: Spacing.md,
    borderRadius: BorderRadius.md,
    marginBottom: Spacing.xs,
  },
  settingInfo: {
    flex: 1,
    paddingRight: Spacing.md,
  },
  settingLabel: {
    ...Typography.titleMedium,
    fontSize: 15,
    fontWeight: '600',
  },
  settingDesc: {
    ...Typography.bodySm,
    fontSize: 12,
    marginTop: 2,
  },
  rowRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  testBtn: {
    borderWidth: 1,
    borderRadius: BorderRadius.sm,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  testBtnText: {
    ...Typography.labelSm,
    fontSize: 11,
    fontWeight: '600',
  },
  strengthBlock: {
    marginTop: Spacing.xs,
    marginBottom: Spacing.sm,
    paddingHorizontal: Spacing.xs,
  },
  subLabel: {
    ...Typography.labelSm,
    marginBottom: Spacing.xs,
  },
  presetRow: {
    flexDirection: 'row',
    gap: Spacing.sm,
  },
  presetBtn: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: BorderRadius.sm,
    alignItems: 'center',
  },
  presetText: {
    ...Typography.labelSm,
    fontSize: 12,
  },
  categoryCard: {
    borderRadius: BorderRadius.md,
    padding: Spacing.xs,
  },
  categoryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: Spacing.sm,
    paddingVertical: Spacing.sm,
  },
  catInfo: {
    flex: 1,
    paddingRight: Spacing.md,
  },
  catName: {
    ...Typography.titleMedium,
    fontSize: 14,
    fontWeight: '600',
  },
  catDesc: {
    ...Typography.bodySm,
    fontSize: 12,
    marginTop: 1,
  },
  divider: {
    height: 1,
    backgroundColor: 'rgba(0,0,0,0.06)',
    marginHorizontal: Spacing.sm,
  },
  doneBtn: {
    borderRadius: BorderRadius.md,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: Spacing.sm,
  },
  doneBtnText: {
    ...Typography.labelLg,
    fontSize: 16,
    fontWeight: '700',
  },
});

