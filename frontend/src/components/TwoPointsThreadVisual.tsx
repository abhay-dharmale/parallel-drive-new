import React, { useEffect } from 'react';
import { View, StyleSheet, Text, Dimensions } from 'react-native';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withTiming,
  withRepeat,
  withSequence,
  Easing,
  interpolate,
} from 'react-native-reanimated';

interface Props {
  mode?: 'hero' | 'live' | 'waiting';
  distanceMeters?: number | null;
  bearingDegrees?: number | null;
  partnerName?: string;
  isTogether?: boolean;
  isFarApart?: boolean;
  isSignalLost?: boolean;
  isDark?: boolean;
  size?: number;
}

export default function TwoPointsThreadVisual({
  mode = 'hero',
  distanceMeters,
  bearingDegrees = 45,
  partnerName = 'Partner',
  isTogether = false,
  isFarApart = false,
  isSignalLost = false,
  isDark = true,
  size = 320,
}: Props): React.ReactElement {
  const pulseAnim = useSharedValue(0);
  const partnerScale = useSharedValue(1);

  useEffect(() => {
    pulseAnim.value = withRepeat(
      withSequence(
        withTiming(1, { duration: 2400, easing: Easing.inOut(Easing.ease) }),
        withTiming(0, { duration: 2400, easing: Easing.inOut(Easing.ease) })
      ),
      -1,
      true
    );
  }, [pulseAnim]);

  // Center coordinate
  const center = size / 2;

  // In hero mode: fixed offset
  // In live mode: calculate position based on bearingDegrees and distance rings
  let partnerX = center + 55;
  let partnerY = center - 60;

  if (mode === 'live' && bearingDegrees !== null) {
    const rad = ((bearingDegrees - 90) * Math.PI) / 180;
    // Scale distance within rings (min radius 45, max radius size/2 - 35)
    let distRadius = center * 0.65;
    if (isTogether) distRadius = 40;
    else if (distanceMeters && distanceMeters < 500) distRadius = center * 0.4;
    else if (distanceMeters && distanceMeters < 1000) distRadius = center * 0.6;
    else distRadius = center * 0.78;

    partnerX = center + distRadius * Math.cos(rad);
    partnerY = center + distRadius * Math.sin(rad);
  }

  const dx = partnerX - center;
  const dy = partnerY - center;
  const threadLength = Math.hypot(dx, dy);
  const threadAngle = Math.atan2(dy, dx) * (180 / Math.PI);

  const ringColor = isDark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(10, 18, 48, 0.07)';
  const cobalt = isDark ? '#4D74FF' : '#1B46F5';
  const mint = isDark ? '#5CE0A8' : '#0F4D38';
  const mintGlow = isDark ? 'rgba(92, 224, 168, 0.08)' : 'rgba(15, 77, 56, 0.05)';
  const cobaltGlow = isDark ? 'rgba(77, 116, 255, 0.08)' : 'rgba(27, 70, 245, 0.05)';

  const userAuraStyle = useAnimatedStyle(() => {
    const scale = interpolate(pulseAnim.value, [0, 1], [1, 1.35]);
    const opacity = interpolate(pulseAnim.value, [0, 1], [0.5, 0.1]);
    return {
      transform: [{ scale }],
      opacity,
    };
  });

  return (
    <View style={[styles.container, { width: size, height: size }]}>
      {/* Soft Blurred Gradient Orbs in Background */}
      <View
        style={[
          styles.softOrb,
          {
            top: center - 70,
            left: center - 90,
            width: 140,
            height: 140,
            backgroundColor: cobaltGlow,
            borderRadius: 70,
          },
        ]}
      />
      {mode !== 'waiting' && (
        <View
          style={[
            styles.softOrb,
            {
              top: partnerY - 50,
              left: partnerX - 50,
              width: 120,
              height: 120,
              backgroundColor: mintGlow,
              borderRadius: 60,
            },
          ]}
        />
      )}

      {/* Concentric Distance Rings */}
      <View
        style={[
          styles.ring,
          {
            width: size * 0.35,
            height: size * 0.35,
            borderRadius: (size * 0.35) / 2,
            borderColor: ringColor,
            top: center - (size * 0.35) / 2,
            left: center - (size * 0.35) / 2,
          },
        ]}
      />
      <View
        style={[
          styles.ring,
          {
            width: size * 0.62,
            height: size * 0.62,
            borderRadius: (size * 0.62) / 2,
            borderColor: ringColor,
            top: center - (size * 0.62) / 2,
            left: center - (size * 0.62) / 2,
          },
        ]}
      />
      <View
        style={[
          styles.ring,
          {
            width: size * 0.9,
            height: size * 0.9,
            borderRadius: (size * 0.9) / 2,
            borderColor: ringColor,
            top: center - (size * 0.9) / 2,
            left: center - (size * 0.9) / 2,
          },
        ]}
      />

      {/* Connecting Thread between Center and Partner */}
      {mode !== 'waiting' && (
        <View
          style={[
            styles.threadContainer,
            {
              top: center,
              left: center,
              width: threadLength,
              transform: [{ rotate: `${threadAngle}deg` }],
            },
          ]}
        >
          <View
            style={[
              styles.threadLine,
              {
                borderBottomColor: isTogether ? mint : isFarApart || isSignalLost ? ringColor : mint,
                borderStyle: isFarApart || isSignalLost || mode === 'hero' ? 'dotted' : 'solid',
                opacity: isSignalLost ? 0.4 : 0.85,
              },
            ]}
          />
        </View>
      )}

      {/* Center Point (You / User) */}
      <Animated.View
        style={[
          styles.userAura,
          {
            top: center - 16,
            left: center - 16,
            backgroundColor: cobalt,
          },
          userAuraStyle,
        ]}
      />
      <View
        style={[
          styles.userDot,
          {
            top: center - 7,
            left: center - 7,
            backgroundColor: cobalt,
            borderColor: isDark ? '#EEF2FF' : '#FFFFFF',
          },
        ]}
      />

      {/* Partner Point (or dashed ring in waiting state) */}
      {mode === 'waiting' ? (
        <View
          style={[
            styles.partnerWaitingRing,
            {
              top: partnerY - 14,
              left: partnerX - 14,
              borderColor: isDark ? 'rgba(255, 255, 255, 0.25)' : 'rgba(10, 18, 48, 0.25)',
            },
          ]}
        />
      ) : (
        <View
          style={[
            styles.partnerPointContainer,
            {
              top: partnerY - 12,
              left: partnerX - 12,
            },
          ]}
        >
          <View
            style={[
              styles.partnerDot,
              {
                backgroundColor: isSignalLost ? 'transparent' : mint,
                borderColor: mint,
                borderWidth: isSignalLost ? 2 : 0,
              },
            ]}
          />
          {mode === 'live' && partnerName && (
            <View
              style={[
                styles.partnerLabelPill,
                {
                  backgroundColor: isDark ? 'rgba(15, 22, 49, 0.9)' : 'rgba(255, 255, 255, 0.9)',
                  borderColor: ringColor,
                },
              ]}
            >
              <Text style={[styles.partnerLabelText, { color: isDark ? '#EEF2FF' : '#0A1230' }]}>
                {partnerName}
              </Text>
            </View>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'relative',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
  },
  softOrb: {
    position: 'absolute',
  },
  ring: {
    position: 'absolute',
    borderWidth: 1,
  },
  threadContainer: {
    position: 'absolute',
    height: 1,
    transformOrigin: 'left center',
    justifyContent: 'center',
  },
  threadLine: {
    width: '100%',
    height: 1,
    borderBottomWidth: 2,
  },
  userAura: {
    position: 'absolute',
    width: 32,
    height: 32,
    borderRadius: 16,
  },
  userDot: {
    position: 'absolute',
    width: 14,
    height: 14,
    borderRadius: 7,
    borderWidth: 2.5,
    zIndex: 10,
  },
  partnerWaitingRing: {
    position: 'absolute',
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 2,
    borderStyle: 'dashed',
  },
  partnerPointContainer: {
    position: 'absolute',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 10,
  },
  partnerDot: {
    width: 24,
    height: 24,
    borderRadius: 12,
  },
  partnerLabelPill: {
    marginTop: 4,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 10,
    borderWidth: 1,
  },
  partnerLabelText: {
    fontSize: 11,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
});
