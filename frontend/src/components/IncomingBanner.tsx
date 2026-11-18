import React, { useEffect, useRef, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Animated,
} from 'react-native';
import { Colors, Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { IncomingEvent, Song } from '../context/AppContext';
import AppIcon, { IconName } from './AppIcon';

interface IncomingBannerProps {
  event: IncomingEvent;
  onDismiss: () => void;
}

const AUTO_DISMISS_MS = 3500;

export default function IncomingBanner({ event, onDismiss }: IncomingBannerProps): React.ReactElement {
  const translateY = useRef(new Animated.Value(-100)).current;
  const opacity = useRef(new Animated.Value(0)).current;

  // Stable dismiss function using useCallback so the useEffect dep array is correct
  const dismiss = useCallback(() => {
    Animated.parallel([
      Animated.timing(translateY, {
        toValue: -100,
        duration: 250,
        useNativeDriver: true,
      }),
      Animated.timing(opacity, {
        toValue: 0,
        duration: 250,
        useNativeDriver: true,
      }),
    ]).start(() => onDismiss());
  }, [translateY, opacity, onDismiss]);

  useEffect(() => {
    // Slide in
    Animated.parallel([
      Animated.spring(translateY, {
        toValue: 0,
        tension: 80,
        friction: 10,
        useNativeDriver: true,
      }),
      Animated.timing(opacity, {
        toValue: 1,
        duration: 200,
        useNativeDriver: true,
      }),
    ]).start();

    const timer = setTimeout(dismiss, AUTO_DISMISS_MS);
    return () => clearTimeout(timer);
  }, [event.id, dismiss, translateY, opacity]);

  const { iconName, text } = getBannerContent(event);

  return (
    <Animated.View
      style={[styles.banner, { transform: [{ translateY }], opacity }]}
    >
      <TouchableOpacity
        style={styles.inner}
        onPress={dismiss}
        activeOpacity={0.9}
        accessibilityRole="button"
        accessibilityLabel="Dismiss notification"
      >
        <AppIcon name={iconName} size={20} color="#FFFFFF" style={{ marginRight: Spacing.sm }} />
        <Text style={styles.text} numberOfLines={2}>
          {text}
        </Text>
        <AppIcon name="close" size={16} color="#FFFFFF" style={{ marginLeft: Spacing.sm }} />
      </TouchableOpacity>
    </Animated.View>
  );
}

function getBannerContent(event: IncomingEvent): { iconName: IconName; text: string } {
  switch (event.type) {
    case 'music_play': {
      const d = event.data as { fromName: string; song: Song };
      return {
        iconName: 'music',
        text: `${d.fromName} is playing "${d.song.title}" — Play Together?`,
      };
    }
    case 'music_pause': {
      const d = event.data as { userName: string };
      return { iconName: 'pause', text: `${d.userName} paused the music` };
    }
    case 'music_seek': {
      return { iconName: 'next', text: 'Partner seeked the track' };
    }
    case 'vibe_sent': {
      const d = event.data as { vibeEmoji: string; userName: string };
      return { iconName: 'sparkles', text: `${d.userName} sent a vibe` };
    }
    case 'quick_message': {
      const d = event.data as { message: string; userName: string };
      return { iconName: 'sparkles', text: `${d.userName}: ${d.message}` };
    }
    case 'destination_changed': {
      const d = event.data as { destination: string; userName: string };
      return { iconName: 'destination', text: `${d.userName} updated destination to ${d.destination}` };
    }
    default:
      return { iconName: 'notifications', text: 'New activity from your partner' };
  }
}

const styles = StyleSheet.create({
  banner: {
    position: 'absolute',
    top: 12,
    left: Spacing.lg,
    right: Spacing.lg,
    zIndex: 200,
    borderRadius: BorderRadius.lg,
    backgroundColor: Colors.inverseSurface,
    ...Shadows.ambient,
  },
  inner: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    gap: Spacing.md,
    borderRadius: BorderRadius.lg,
  },
  icon: { fontSize: 22 },
  text: {
    ...Typography.bodyMd,
    color: Colors.inverseOnSurface,
    flex: 1,
    lineHeight: 20,
  },
  dismissIcon: {
    ...Typography.labelMd,
    color: Colors.inverseOnSurface,
  },
});
