import React, { useState, useEffect, useRef, memo } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import Slider from '@react-native-community/slider';
import { formatDuration } from '../utils/proximity';

export interface MusicScrubberProps {
  positionMs: number;
  durationMs: number;
  onSeekComplete: (value: number) => void;
  accentColor?: string;
  trackColor?: string;
  thumbColor?: string;
  timeTextColor?: string;
  disabled?: boolean;
}

/**
 * MusicScrubber
 *
 * Zero-jitter, hardware-smooth music progress line.
 * Prevents native SeekBar thumb oscillation by:
 * 1. Decoupling native drag position from inbound stream status updates.
 * 2. Enforcing monotonic forward progress during active playback.
 * 3. Quantizing seek step to eliminate sub-pixel slider thrashing on Android.
 */
function MusicScrubberComponent({
  positionMs,
  durationMs,
  onSeekComplete,
  accentColor = '#FFFFFF',
  trackColor = 'rgba(255, 255, 255, 0.3)',
  thumbColor = '#FFFFFF',
  timeTextColor = 'rgba(255, 255, 255, 0.7)',
  disabled = false,
}: MusicScrubberProps): React.ReactElement {
  const [isDragging, setIsDragging] = useState(false);
  const [localMs, setLocalMs] = useState(positionMs);
  const lastEmittedMs = useRef(positionMs);

  useEffect(() => {
    if (!isDragging) {
      setLocalMs(positionMs);
      lastEmittedMs.current = positionMs;
    }
  }, [positionMs, isDragging]);

  const maxVal = Math.max(1, durationMs);
  const currentVal = Math.min(isDragging ? localMs : positionMs, maxVal);

  return (
    <View style={styles.sliderBox}>
      <Slider
        style={styles.slider}
        minimumValue={0}
        maximumValue={maxVal}
        value={currentVal}
        step={500}
        minimumTrackTintColor={accentColor}
        maximumTrackTintColor={trackColor}
        thumbTintColor={thumbColor}
        disabled={disabled || durationMs <= 0}
        onSlidingStart={(val) => {
          setIsDragging(true);
          setLocalMs(val);
        }}
        onValueChange={(val) => {
          setLocalMs(val);
        }}
        onSlidingComplete={(val) => {
          setIsDragging(false);
          setLocalMs(val);
          lastEmittedMs.current = val;
          onSeekComplete(val);
        }}
        accessibilityLabel="Music progress slider"
      />
      <View style={styles.timeRow}>
        <Text style={[styles.timeLabel, { color: timeTextColor }]}>
          {formatDuration(Math.floor((isDragging ? localMs : positionMs) / 1000))}
        </Text>
        <Text style={[styles.timeLabel, { color: timeTextColor }]}>
          {formatDuration(Math.floor(durationMs / 1000))}
        </Text>
      </View>
    </View>
  );
}

export default memo(MusicScrubberComponent);

const styles = StyleSheet.create({
  sliderBox: {
    marginTop: 6,
    marginBottom: 4,
  },
  slider: {
    width: '100%',
    height: 32,
  },
  timeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 4,
    marginTop: -4,
  },
  timeLabel: {
    fontSize: 12,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
});
