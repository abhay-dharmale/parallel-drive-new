import React, { useEffect } from 'react';
import { View, StyleSheet } from 'react-native';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withRepeat,
  withSequence,
  withTiming,
  Easing,
} from 'react-native-reanimated';

interface Props {
  isPlaying: boolean;
  syncStatus?: 'synced' | 'syncing' | 'error' | 'degraded';
  color?: string;
}

function WaveBar({
  isPlaying,
  index,
  total,
  color,
}: {
  isPlaying: boolean;
  index: number;
  total: number;
  color: string;
}): React.ReactElement {
  // PR #41: animate scaleY (transform, compositor-only) instead of
  // height (layout). Nine bars animating height forced a layout
  // pass every frame on the UI thread while the list scrolled.
  const scale = useSharedValue(index % 2 === 0 ? 0.4 : 0.75);

  useEffect(() => {
    if (isPlaying) {
      const minS = 0.22 + (index % 3) * 0.1;
      const maxS = 0.8 + ((total - index) % 4) * 0.18;
      const dur = 320 + (index % 4) * 80;

      scale.value = withRepeat(
        withSequence(
          withTiming(maxS, { duration: dur, easing: Easing.inOut(Easing.ease) }),
          withTiming(minS, { duration: dur, easing: Easing.inOut(Easing.ease) })
        ),
        -1,
        true
      );
    } else {
      scale.value = withTiming(0.28, { duration: 250 });
    }
  }, [isPlaying, index, total, scale]);

  const barStyle = useAnimatedStyle(() => ({
    transform: [{ scaleY: scale.value }],
  }));

  return (
    <Animated.View
      style={[
        styles.bar,
        { backgroundColor: color },
        barStyle,
      ]}
    />
  );
}

export default function WaveformSyncVisual({
  isPlaying,
  syncStatus = 'synced',
  color = '#FFFFFF',
}: Props): React.ReactElement {
  const barColor =
    syncStatus === 'error'
      ? '#FF6B6B'
      : syncStatus === 'syncing'
      ? 'rgba(255, 255, 255, 0.45)'
      : color;

  return (
    <View style={styles.container}>
      {Array.from({ length: 9 }).map((_, i) => (
        <WaveBar
          key={i}
          index={i}
          total={9}
          isPlaying={isPlaying}
          color={barColor}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    height: 60,
    marginVertical: 12,
  },
  bar: {
    width: 6,
    height: 36,
    borderRadius: 3,
  },
});
