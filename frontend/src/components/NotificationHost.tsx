import React, { useEffect, useRef, useSyncExternalStore } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Animated,
  Platform,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNotification, AppNotification } from '../context/NotificationContext';
import { useTheme } from '../utils/theme';
import { Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import {
  triggerNotificationFeedback,
  getNotificationPreferences,
} from '../services/notificationSettingsService';
import { getBannerTop, subscribeBannerTop } from '../utils/bannerTop';
import AppIcon, { IconName } from './AppIcon';

export default function NotificationHost(): React.ReactElement | null {
  const { activeNotification, dismiss, navigateToTarget } = useNotification();
  const { colors, isDark } = useTheme();
  const insets = useSafeAreaInsets();
  const bannerTop = useSyncExternalStore(subscribeBannerTop, getBannerTop);

  const translateY = useRef(new Animated.Value(-120)).current;
  const opacity = useRef(new Animated.Value(0)).current;
  const currentIdRef = useRef<string | null>(null);
  const lastSignaledIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (activeNotification) {
      currentIdRef.current = activeNotification.id;

      // Check user preferences: if in-app notifications disabled and not critical/actionable, auto-dismiss
      getNotificationPreferences().then((prefs) => {
        const isCritical = activeNotification.priority === 'critical';
        const hasActions = Boolean(activeNotification.actions && activeNotification.actions.length > 0);

        if (!prefs.inAppNotificationsEnabled && !isCritical && !hasActions) {
          dismiss(activeNotification.id);
          return;
        }

        // Trigger sensory feedback once per unique notification
        if (lastSignaledIdRef.current !== activeNotification.id) {
          lastSignaledIdRef.current = activeNotification.id;
          triggerNotificationFeedback(
            (activeNotification.type as any) || 'session',
            isCritical
          ).catch(() => {});
        }
      });

      Animated.parallel([
        Animated.spring(translateY, {
          toValue: 0,
          tension: 85,
          friction: 10,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          toValue: 1,
          duration: 180,
          useNativeDriver: true,
        }),
      ]).start();
    } else {
      Animated.parallel([
        Animated.timing(translateY, {
          toValue: -120,
          duration: 200,
          useNativeDriver: true,
        }),
        Animated.timing(opacity, {
          toValue: 0,
          duration: 180,
          useNativeDriver: true,
        }),
      ]).start(() => {
        currentIdRef.current = null;
      });
    }
  }, [activeNotification, translateY, opacity, dismiss]);

  if (!activeNotification && !currentIdRef.current) {
    return null;
  }

  const notification = activeNotification;
  if (!notification) return null;

  const isCritical = notification.priority === 'critical';

  return (
    <View
      style={[
        styles.overlayContainer,
        { paddingTop: Math.max(bannerTop, insets.top + 6, Spacing.md) },
      ]}
      pointerEvents="box-none"
    >
      <Animated.View
        style={[
          styles.card,
          {
            backgroundColor: isCritical
              ? colors.errorContainer
              : colors.surfaceContainerHighest,
            transform: [{ translateY }],
            opacity,
          },
        ]}
      >
        <TouchableOpacity
          activeOpacity={0.88}
          onPress={() => {
            dismiss(notification.id);
            try {
              if (notification.onPress) {
                notification.onPress();
              } else if (notification.targetTab) {
                navigateToTarget(notification.targetTab);
              } else if (notification.type === 'music') {
                navigateToTarget('music');
              } else if (notification.type === 'route' || notification.type === 'destination') {
                navigateToTarget('destination');
              } else if (notification.type === 'session' || notification.type === 'location') {
                navigateToTarget('partner');
              }
            } catch (err) {
              console.warn('[NotificationHost] onPress callback error:', err);
            }
          }}
          accessibilityRole="button"
          accessibilityLabel={notification.title ? `${notification.title}: ${notification.message}` : notification.message}
        >
          <View style={styles.topRow}>
            <View style={{ marginRight: Spacing.sm, marginTop: 2 }}>
              <AppIcon
                name={getDefaultIconName(notification.type)}
                size={20}
                color={isCritical ? colors.error : colors.primary}
              />
            </View>
            <View style={styles.textContainer}>
              {notification.title ? (
                <Text
                  style={[
                    styles.title,
                    {
                      color: isCritical
                        ? colors.error
                        : colors.onSurface,
                    },
                  ]}
                  numberOfLines={1}
                >
                  {notification.title}
                </Text>
              ) : null}
              <Text
                style={[
                  styles.message,
                  {
                    color: isCritical
                      ? colors.error
                      : colors.onSurface,
                  },
                ]}
                numberOfLines={3}
              >
                {notification.message}
              </Text>
            </View>
            <TouchableOpacity
              onPress={() => dismiss(notification.id)}
              style={styles.closeBtn}
              hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
              accessibilityRole="button"
              accessibilityLabel="Dismiss notification"
            >
              <AppIcon
                name="close"
                size={16}
                color={isCritical ? colors.error : colors.outlineVariant}
              />
            </TouchableOpacity>
          </View>
        </TouchableOpacity>

        {/* Action buttons if actionable */}
        {notification.actions && notification.actions.length > 0 && (
          <View style={styles.actionsRow}>
            {notification.actions.map((act, index) => {
              const isPrimaryAction = act.style === 'primary' || index === 0;
              const isDestructive = act.style === 'destructive';
              return (
                <TouchableOpacity
                  key={`${act.label}-${index}`}
                  style={[
                    styles.actionBtn,
                    isPrimaryAction && {
                      backgroundColor: isDestructive ? colors.error : colors.cobaltFill,
                    },
                    !isPrimaryAction && {
                      backgroundColor: isDark
                        ? 'rgba(255,255,255,0.08)'
                        : 'rgba(0,0,0,0.08)',
                    },
                  ]}
                  onPress={() => {
                    dismiss(notification.id);
                    try {
                      act.onPress();
                    } catch (err) {
                      console.warn('[NotificationHost] action callback error:', err);
                    }
                  }}
                  activeOpacity={0.8}
                  accessibilityRole="button"
                  accessibilityLabel={act.label}
                >
                  <Text
                    style={[
                      styles.actionText,
                      {
                        color: isPrimaryAction
                          ? colors.onPrimary
                          : colors.onSurface,
                      },
                    ]}
                  >
                    {act.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        )}
      </Animated.View>
    </View>
  );
}

function getDefaultIconName(type?: string): IconName {
  switch (type) {
    case 'session':
      return 'connected';
    case 'location':
      return 'location';
    case 'network':
      return 'signal';
    case 'destination':
      return 'destination';
    case 'music':
      return 'music';
    case 'app':
      return 'sparkles';
    default:
      return 'notifications';
  }
}

const styles = StyleSheet.create({
  overlayContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 9999,
    paddingHorizontal: Spacing.lg,
    alignItems: 'center',
  },
  card: {
    width: '100%',
    maxWidth: 520,
    borderRadius: BorderRadius.lg,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    ...Shadows.ambient,
  },
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
  },
  icon: {
    fontSize: 22,
  },
  textContainer: {
    flex: 1,
  },
  title: {
    ...Typography.titleMd,
    fontSize: 14,
    lineHeight: 18,
    marginBottom: 2,
  },
  message: {
    ...Typography.bodyMd,
    lineHeight: 19,
  },
  closeBtn: {
    padding: Spacing.xs,
    marginLeft: Spacing.xs,
  },
  closeText: {
    ...Typography.titleMd,
    fontSize: 14,
  },
  actionsRow: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: Spacing.sm,
    marginTop: Spacing.sm + 2,
    paddingTop: Spacing.xs,
  },
  actionBtn: {
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm - 1,
    borderRadius: BorderRadius.full,
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 70,
  },
  actionText: {
    ...Typography.labelLg,
    fontSize: 13,
    fontWeight: '700',
  },
});
