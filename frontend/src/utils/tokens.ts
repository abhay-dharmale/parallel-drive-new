// ============================================================
// Design tokens — from design.md "The Elevated Companion"
// ============================================================

import { TextStyle, ViewStyle } from 'react-native';

export const Colors = {
  // Brand
  primary: '#00288E',
  primaryContainer: '#1E40AF',
  secondary: '#0058BE',
  secondaryContainer: '#2170E4',
  tertiary: '#003D27',
  tertiaryContainer: '#00563A',

  // Surfaces (layered, no-border approach)
  background: '#FAF8FF',
  surface: '#FAF8FF',
  surfaceContainerLowest: '#FFFFFF',
  surfaceContainerLow: '#F2F3FF',
  surfaceContainer: '#EAEDFF',
  surfaceContainerHigh: '#E2E7FF',
  surfaceContainerHighest: '#DAE2FD',
  surfaceDim: '#D2D9F4',
  surfaceVariant: '#DAE2FD',
  surfaceBright: '#FAF8FF',

  // On-colors
  onBackground: '#131B2E',
  onSurface: '#131B2E',
  onSurfaceVariant: '#444653',
  onPrimary: '#FFFFFF',
  onSecondary: '#FFFFFF',
  onTertiary: '#FFFFFF',
  onPrimaryContainer: '#A8B8FF',
  onSecondaryContainer: '#FEFCFF',
  onTertiaryContainer: '#3FD298',

  // Outlines
  outline: '#757684',
  outlineVariant: '#C4C5D5',

  // Status
  error: '#BA1A1A',
  errorContainer: '#FFDAD6',
  onError: '#FFFFFF',
  onErrorContainer: '#93000A',

  // Inverse
  inverseSurface: '#283044',
  inverseOnSurface: '#EEF0FF',
  inversePrimary: '#B8C4FF',

  // Fixed
  primaryFixed: '#DDE1FF',
  primaryFixedDim: '#B8C4FF',
  secondaryFixed: '#D8E2FF',
  secondaryFixedDim: '#ADC6FF',
  tertiaryFixed: '#6FFBBE',
  tertiaryFixedDim: '#4EDEA3',
} as const;

export const FontFamilies = {
  headline: 'Manrope_700Bold',
  headlineSemiBold: 'Manrope_600SemiBold',
  headlineMedium: 'Manrope_500Medium',
  body: 'PlusJakartaSans_400Regular',
  bodyMedium: 'PlusJakartaSans_500Medium',
  bodySemiBold: 'PlusJakartaSans_600SemiBold',
  bodyBold: 'PlusJakartaSans_700Bold',
} as const;

export const Spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
  xxxl: 48,
} as const;

export const BorderRadius = {
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  full: 999,
} as const;

/**
 * Typography tokens — typed as TextStyle so spreads into StyleSheet work correctly.
 * Never use these on ViewStyle-only properties.
 */
export const Typography: Record<string, TextStyle> = {
  displayLg: {
    fontFamily: FontFamilies.headline,
    fontSize: 32,
    lineHeight: 40,
  },
  headlineLg: {
    fontFamily: FontFamilies.headline,
    fontSize: 24,
    lineHeight: 32,
  },
  headlineMd: {
    fontFamily: FontFamilies.headlineSemiBold,
    fontSize: 20,
    lineHeight: 28,
  },
  titleLg: {
    fontFamily: FontFamilies.headlineSemiBold,
    fontSize: 18,
    lineHeight: 24,
  },
  titleMd: {
    fontFamily: FontFamilies.bodyBold,
    fontSize: 16,
    lineHeight: 22,
  },
  bodyLg: {
    fontFamily: FontFamilies.body,
    fontSize: 16,
    lineHeight: 24,
  },
  bodyMd: {
    fontFamily: FontFamilies.body,
    fontSize: 14,
    lineHeight: 20,
  },
  bodySm: {
    fontFamily: FontFamilies.body,
    fontSize: 12,
    lineHeight: 16,
  },
  labelLg: {
    fontFamily: FontFamilies.bodyMedium,
    fontSize: 14,
    lineHeight: 20,
  },
  labelMd: {
    fontFamily: FontFamilies.bodyMedium,
    fontSize: 12,
    lineHeight: 16,
  },
};

// Gradient for CTAs — 135° deep blue
export const GradientCTA = {
  colors: ['#00288E', '#0058BE'] as [string, string],
  start: { x: 0, y: 0 },
  end: { x: 1, y: 1 },
};

// Ambient shadow (not a drop shadow)
export const Shadows: Record<string, ViewStyle> = {
  ambient: {
    shadowColor: '#131B2E',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.06,
    shadowRadius: 16,
    elevation: 3,
  },
  card: {
    shadowColor: '#131B2E',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.04,
    shadowRadius: 8,
    elevation: 2,
  },
};
