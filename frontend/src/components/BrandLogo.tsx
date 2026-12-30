import React, { useEffect } from 'react';
import { View, Text, StyleSheet, ViewStyle } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withDelay,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { Colors, FontFamilies } from '../utils/tokens';

interface Props {
  size?: number;
  showWordmark?: boolean;
  animated?: boolean;
  style?: ViewStyle;
  /** Passed in, not read from the theme: the crash screen uses this
   *  logo too and may render without a theme. */
  textColor?: string;
  mutedColor?: string;
}

export default function BrandLogo({
  size = 64,
  showWordmark = true,
  animated = true,
  style,
  textColor = Colors.onBackground,
  mutedColor = Colors.onSurfaceVariant,
}: Props): React.ReactElement {
  const progress = useSharedValue(animated ? 0 : 1);
  const connector = useSharedValue(animated ? 0 : 1);

  useEffect(() => {
    if (!animated) return;
    progress.value = withSequence(
      withTiming(0.15, { duration: 180, easing: Easing.out(Easing.quad) }),
      withSpring(1, { damping: 13, stiffness: 160, mass: 0.7 })
    );
    connector.value = withDelay(
      260,
      withTiming(1, { duration: 320, easing: Easing.out(Easing.cubic) })
    );
  }, [animated, connector, progress]);

  const leftStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [
      { translateX: -10 + progress.value * 10 },
      { translateY: 4 - progress.value * 4 },
      { rotate: '-18deg' },
      { scale: 0.82 + progress.value * 0.18 },
    ],
  }));

  const rightStyle = useAnimatedStyle(() => ({
    opacity: progress.value,
    transform: [
      { translateX: 10 - progress.value * 10 },
      { translateY: -4 + progress.value * 4 },
      { rotate: '18deg' },
      { scale: 0.82 + progress.value * 0.18 },
    ],
  }));

  const connectorStyle = useAnimatedStyle(() => ({
    opacity: connector.value,
    transform: [
      { scaleX: connector.value },
      { scaleY: 0.9 + connector.value * 0.1 },
    ],
  }));

  const markSize = size;
  const laneWidth = Math.max(8, Math.round(size * 0.15));
  const laneHeight = Math.max(28, Math.round(size * 0.62));
  const bridgeWidth = Math.max(16, Math.round(size * 0.32));
  const bridgeHeight = Math.max(6, Math.round(size * 0.11));

  return (
    <View style={[styles.wrapper, style]}>
      <View style={[styles.mark, { width: markSize, height: markSize }]}>
        <Animated.View
          style={[
            styles.lane,
            {
              width: laneWidth,
              height: laneHeight,
              left: markSize * 0.31,
              top: markSize * 0.19,
              borderRadius: laneWidth,
              backgroundColor: Colors.primary,
            },
            leftStyle,
          ]}
        />
        <Animated.View
          style={[
            styles.lane,
            {
              width: laneWidth,
              height: laneHeight,
              right: markSize * 0.31,
              top: markSize * 0.19,
              borderRadius: laneWidth,
              backgroundColor: Colors.secondary,
            },
            rightStyle,
          ]}
        />
        <Animated.View
          style={[
            styles.bridge,
            {
              width: bridgeWidth,
              height: bridgeHeight,
              left: (markSize - bridgeWidth) / 2,
              top: (markSize - bridgeHeight) / 2,
              borderRadius: bridgeHeight,
              backgroundColor: Colors.tertiary,
            },
            connectorStyle,
          ]}
        />
      </View>

      {showWordmark && (
        <View style={styles.wordmark}>
          <Text style={[styles.name, { color: textColor }]}>Parallel Drive</Text>
          <Text style={[styles.tagline, { color: mutedColor }]}>drive together, stay private.</Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: { alignItems: 'center' },
  mark: {
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'visible',
  },
  lane: {
    position: 'absolute',
  },
  bridge: {
    position: 'absolute',
  },
  wordmark: {
    alignItems: 'center',
    marginTop: 12,
  },
  name: {
    fontFamily: FontFamilies.headline,
    fontSize: 17,
    letterSpacing: -0.3,
  },
  tagline: {
    marginTop: 2,
    fontFamily: FontFamilies.bodyMedium,
    fontSize: 10,
    letterSpacing: 0.2,
  },
});
