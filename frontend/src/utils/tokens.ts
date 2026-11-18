// ============================================================
// Design tokens — from design.md "The Elevated Companion"
// ============================================================

import { TextStyle, ViewStyle } from 'react-native';

export const Colors = {
  // 2027 Core Design Tokens
  cobalt: '#1B46F5',
  moss: '#0F4D38',
  mint: '#BDEFD8',
  mintDark: '#5CE0A8',
  ink: '#0A1230',
  muted: '#6B7391',
  bgDay: '#F4F6FC',
  bgNight: '#060A1C',
  bgNightRadial: '#10205E',

  // Brand
  primary: '#1B46F5',
  primaryContainer: '#0A1230',
  secondary: '#0F4D38',
  secondaryContainer: '#BDEFD8',
  tertiary: '#0F4D38',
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
  base: 20,
  xl: 24,
  xxl: 32,
  xl3: 40,
  xxxl: 48,
} as const;

export const BorderRadius = {
  xs: 4,
  sm: 8,
  md: 12,
  codeCell: 18,
  lg: 16,
  xl: 24,
  tile: 26,
  pill: 30,
  sheet: 36,
  full: 999,
} as const;

export type TypographyVariant =
  | 'liveDistance'
  | 'nameInput'
  | 'welcomeHeadline'
  | 'screenTitle'
  | 'secondaryHeading'
  | 'sectionTitle'
  | 'body2027'
  | 'secondary2027'
  | 'meta2027'
  | 'displayLg'
  | 'headlineLg'
  | 'headlineMd'
  | 'titleLg'
  | 'titleMd'
  | 'bodyLg'
  | 'bodyMd'
  | 'bodySm'
  | 'labelLg'
  | 'labelMd'
  | 'labelSm'
  | 'labelSmall'
  | 'labelMedium'
  | 'labelLarge'
  | 'bodySmall'
  | 'bodyMedium'
  | 'titleMedium'
  | 'titleLarge'
  | 'headlineMedium'
  | 'headlineLarge'
  | 'displayLarge';

const rawTypography = {
  liveDistance: {
    fontFamily: FontFamilies.headline,
    fontSize: 112,
    lineHeight: 112,
    fontWeight: '700' as const,
    letterSpacing: -4,
  },
  nameInput: {
    fontFamily: FontFamilies.headline,
    fontSize: 64,
    lineHeight: 70,
    fontWeight: '700' as const,
    letterSpacing: -2,
  },
  welcomeHeadline: {
    fontFamily: FontFamilies.headline,
    fontSize: 50,
    lineHeight: 52,
    fontWeight: '700' as const,
    letterSpacing: -2,
  },
  screenTitle: {
    fontFamily: FontFamilies.headline,
    fontSize: 40,
    lineHeight: 44,
    fontWeight: '700' as const,
    letterSpacing: -1.5,
  },
  secondaryHeading: {
    fontFamily: FontFamilies.headline,
    fontSize: 34,
    lineHeight: 40,
    fontWeight: '600' as const,
    letterSpacing: -1,
  },
  sectionTitle: {
    fontFamily: FontFamilies.headline,
    fontSize: 26,
    lineHeight: 32,
    fontWeight: '600' as const,
    letterSpacing: -0.5,
  },
  body2027: {
    fontFamily: FontFamilies.body,
    fontSize: 18,
    lineHeight: 26,
    letterSpacing: -0.2,
  },
  secondary2027: {
    fontFamily: FontFamilies.body,
    fontSize: 16,
    lineHeight: 22,
    letterSpacing: -0.1,
  },
  meta2027: {
    fontFamily: FontFamilies.bodyMedium,
    fontSize: 14,
    lineHeight: 18,
    letterSpacing: 0,
  },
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
  labelSm: {
    fontFamily: FontFamilies.bodyMedium,
    fontSize: 11,
    lineHeight: 14,
  },
};

/**
 * Strict, closed typography tokens.
 * Spreads into StyleSheet safely with compile-time verification.
 */
export const Typography: Record<TypographyVariant, TextStyle> = {
  ...rawTypography,
  // Material / Legacy aliases mapped directly to 2027 canonical tokens
  labelSmall: rawTypography.labelSm,
  labelMedium: rawTypography.labelMd,
  labelLarge: rawTypography.labelLg,
  bodySmall: rawTypography.bodySm,
  bodyMedium: rawTypography.bodyMd,
  titleMedium: rawTypography.titleMd,
  titleLarge: rawTypography.titleLg,
  headlineMedium: rawTypography.headlineMd,
  headlineLarge: rawTypography.headlineLg,
  displayLarge: rawTypography.displayLg,
};

// Gradient for CTAs — 135° deep blue
export const GradientCTA = {
  colors: ['#1B46F5', '#2563EB'] as [string, string],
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
