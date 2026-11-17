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
  const height = useSharedValue(index % 2 === 0 ? 14 : 26);

  useEffect(() => {
    if (isPlaying) {
      const minH = 8 + (index % 3) * 4;
      const maxH = 28 + ((total - index) % 4) * 8;
      const dur = 320 + (index % 4) * 80;

      height.value = withRepeat(
        withSequence(
          withTiming(maxH, { duration: dur, easing: Easing.inOut(Easing.ease) }),
          withTiming(minH, { duration: dur, easing: Easing.inOut(Easing.ease) })
        ),
        -1,
        true
      );
    } else {
      height.value = withTiming(10, { duration: 250 });
    }
  }, [isPlaying, index, total, height]);

  const barStyle = useAnimatedStyle(() => ({
    height: height.value,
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
    borderRadius: 3,
  },
});
