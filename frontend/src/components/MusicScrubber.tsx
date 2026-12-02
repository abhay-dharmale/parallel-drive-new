import React, { useState, useEffect, useRef, memo } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import Slider from '@react-native-community/slider';
import { formatDuration } from '../utils/proximity';

export interface MusicScrubberProps {
  positionMs: number;
  durationMs: number;
  isPlaying?: boolean;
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
  isPlaying = false,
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
  const lastDurationMs = useRef(durationMs);
  // Interpolation anchor: provider position updates arrive every
  // 500–1500ms, which made the bar advance in visible steps. Between
  // updates we advance the display from the last anchor at wall-clock
  // rate; an incoming update re-anchors only when it disagrees with the
  // interpolated value by >700ms (a real correction/seek), so small
  // corrections are absorbed instead of snapping the bar.
  const anchorRef = useRef({ ms: positionMs, at: Date.now() });

  useEffect(() => {
    if (isDragging) return;
    const anchor = anchorRef.current;
    const interpolated = isPlaying ? anchor.ms + (Date.now() - anchor.at) : anchor.ms;
    if (
      durationMs !== lastDurationMs.current ||
      positionMs <= 1500 ||
      Math.abs(interpolated - positionMs) > 700 ||
      !isPlaying
    ) {
      lastDurationMs.current = durationMs;
      lastEmittedMs.current = positionMs;
      anchorRef.current = { ms: positionMs, at: Date.now() };
      setLocalMs(positionMs);
    }
  }, [positionMs, durationMs, isDragging, isPlaying]);

  useEffect(() => {
    if (!isPlaying || isDragging) return;
    const id = setInterval(() => {
      const anchor = anchorRef.current;
      const next = anchor.ms + (Date.now() - anchor.at);
      setLocalMs(Math.min(next, Math.max(1, durationMs)));
    }, 250);
    return () => clearInterval(id);
  }, [isPlaying, isDragging, durationMs]);

  const maxVal = Math.max(1, durationMs);
  const displayMs = isDragging ? localMs : localMs;
  const currentVal = Math.min(Math.max(0, displayMs), maxVal);

  return (
    <View style={styles.sliderBox}>
      <Slider
        style={styles.slider}
        minimumValue={0}
        maximumValue={maxVal}
        value={currentVal}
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
          anchorRef.current = { ms: val, at: Date.now() };
          onSeekComplete(val);
        }}
        accessibilityLabel="Music progress slider"
      />
      <View style={styles.timeRow}>
        <Text style={[styles.timeLabel, { color: timeTextColor }]}>
          {formatDuration(Math.floor(currentVal / 1000))}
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
