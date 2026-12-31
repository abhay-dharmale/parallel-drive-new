import React, { createContext, useContext, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useColorScheme } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

export type ThemeMode = 'light' | 'dark' | 'system';

export interface ThemeColors {
  // 2027 Core Tokens
  bg: string;
  surface: string;
  ink: string;
  muted: string;
  cobalt: string;
  /** Blue behind white text; cobalt itself is too pale in dark. */
  cobaltFill: string;
  moss: string;
  mint: string;
  line: string;

  // Semantic & Unified Token Architecture
  background: string;
  backgroundElevated: string;
  surfaceElevated: string;
  surfacePressed: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  textDisabled: string;
  borderDefault: string;
  borderSubtle: string;
  borderFocused: string;
  accentPrimary: string;
  accentSecondary: string;

  // Semantic & Backward-compatible mappings
  primary: string;
  primaryContainer: string;
  secondary: string;
  secondaryContainer: string;
  tertiary: string;

  surfaceContainerLowest: string;
  surfaceContainerLow: string;
  surfaceContainer: string;
  surfaceContainerHigh: string;
  surfaceContainerHighest: string;

  onBackground: string;
  onSurface: string;
  onSurfaceVariant: string;
  onPrimary: string;
  onSecondary: string;

  outline: string;
  outlineVariant: string;

  error: string;
  errorContainer: string;
  onError: string;
  success: string;
  warning: string;
  info: string;

  cardBg: string;
  tabBarBg: string;
  inputBg: string;
  divider: string;
  badgeBg: string;
  isDark: boolean;
}

export const LightColors: ThemeColors = {
  // 2027 Core Tokens
  bg: '#F4F6FC',
  surface: '#FFFFFF',
  ink: '#0A1230',
  muted: '#5F6786',
  cobalt: '#1B46F5',
  cobaltFill: '#1B46F5',
  moss: '#0F4D38',
  mint: '#BDEFD8',
  line: 'rgba(10, 18, 48, 0.08)',

  // Semantic & Unified Tokens
  background: '#F4F6FC',
  backgroundElevated: '#FFFFFF',
  surfaceElevated: '#FFFFFF',
  surfacePressed: '#EDF1FA',
  textPrimary: '#0A1230',
  // 4.5:1 or better on every light surface (was #6B7391: 4.1).
  textSecondary: '#5F6786',
  textMuted: '#94A3B8',
  textDisabled: '#CBD5E1',
  borderDefault: 'rgba(10, 18, 48, 0.12)',
  borderSubtle: 'rgba(10, 18, 48, 0.06)',
  borderFocused: '#1B46F5',
  accentPrimary: '#1B46F5',
  accentSecondary: '#0F4D38',

  // Semantic mappings
  primary: '#1B46F5',
  primaryContainer: '#0A1230',
  secondary: '#0F4D38',
  secondaryContainer: '#BDEFD8',
  tertiary: '#0F4D38',

  surfaceContainerLowest: '#FFFFFF',
  surfaceContainerLow: '#FFFFFF',
  surfaceContainer: '#EDF1FA',
  surfaceContainerHigh: '#E5EBF8',
  surfaceContainerHighest: '#DCE4F5',

  onBackground: '#0A1230',
  onSurface: '#0A1230',
  onSurfaceVariant: '#5F6786',
  onPrimary: '#FFFFFF',
  onSecondary: '#FFFFFF',

  outline: '#5F6786',
  outlineVariant: 'rgba(10, 18, 48, 0.08)',

  error: '#BA1A1A',
  errorContainer: '#FFDAD6',
  onError: '#FFFFFF',
  success: '#10B981',
  warning: '#F59E0B',
  info: '#3B82F6',

  cardBg: '#FFFFFF',
  tabBarBg: '#FFFFFF',
  inputBg: '#FFFFFF',
  divider: 'rgba(10, 18, 48, 0.08)',
  badgeBg: '#EDF1FA',
  isDark: false,
};

/** Status words ("Live", "Last seen"). The bright dot colours are
 *  unreadable as text on light surfaces. */
export function statusTextColor(kind: 'live' | 'stale', isDark: boolean): string {
  if (kind === 'live') return isDark ? '#5CE0A8' : '#0F4D38';
  return isDark ? '#FBBF24' : '#92400E';
}

export const DarkColors: ThemeColors = {
  // 2027 Core Tokens (Midnight)
  bg: '#060A1C',
  surface: '#0F1631',
  ink: '#EEF2FF',
  muted: '#8D96BD',
  cobalt: '#4D74FF',
  cobaltFill: '#3F63E8',
  moss: '#0F4D38',
  mint: '#5CE0A8',
  line: 'rgba(255, 255, 255, 0.09)',

  // Semantic & Unified Tokens
  background: '#060A1C',
  backgroundElevated: '#0F1631',
  surfaceElevated: '#141D3D',
  surfacePressed: '#1A254C',
  textPrimary: '#EEF2FF',
  textSecondary: '#8D96BD',
  textMuted: '#64748B',
  textDisabled: '#475569',
  borderDefault: 'rgba(255, 255, 255, 0.12)',
  borderSubtle: 'rgba(255, 255, 255, 0.06)',
  borderFocused: '#4D74FF',
  accentPrimary: '#4D74FF',
  accentSecondary: '#5CE0A8',

  // Semantic mappings
  primary: '#4D74FF',
  primaryContainer: '#1B46F5',
  secondary: '#5CE0A8',
  secondaryContainer: '#10205E',
  tertiary: '#5CE0A8',

  surfaceContainerLowest: '#0A1026',
  surfaceContainerLow: '#0F1631',
  surfaceContainer: '#141D3D',
  surfaceContainerHigh: '#1A254C',
  surfaceContainerHighest: '#222F5F',

  onBackground: '#EEF2FF',
  onSurface: '#EEF2FF',
  onSurfaceVariant: '#8D96BD',
  onPrimary: '#FFFFFF',
  onSecondary: '#060A1C',

  outline: '#8D96BD',
  outlineVariant: 'rgba(255, 255, 255, 0.09)',

  error: '#FF6B6B',
  errorContainer: '#4D1414',
  onError: '#FFFFFF',
  success: '#5CE0A8',
  warning: '#FBBF24',
  info: '#60A5FA',

  cardBg: '#0F1631',
  tabBarBg: '#0F1631',
  inputBg: '#0F1631',
  divider: 'rgba(255, 255, 255, 0.09)',
  badgeBg: '#141D3D',
  isDark: true,
};

interface ThemeContextType {
  mode: ThemeMode;
  colors: ThemeColors;
  isDark: boolean;
  setMode: (mode: ThemeMode) => void;
  toggleTheme: () => void;
}

const THEME_STORAGE_KEY = '@parallel_drive_theme_mode';

const ThemeContext = createContext<ThemeContextType>({
  mode: 'system',
  colors: LightColors,
  isDark: false,
  setMode: () => {},
  toggleTheme: () => {},
});

export function ThemeProvider({ children }: { children: React.ReactNode }): React.ReactElement {
  const systemScheme = useColorScheme();
  const [mode, setModeState] = useState<ThemeMode>('system');

  useEffect(() => {
    AsyncStorage.getItem(THEME_STORAGE_KEY)
      .then((stored) => {
        if (stored === 'light' || stored === 'dark' || stored === 'system') {
          setModeState(stored);
        }
      })
      .catch(() => {});
  }, []);

  const setMode = useCallback((newMode: ThemeMode) => {
    setModeState(newMode);
    AsyncStorage.setItem(THEME_STORAGE_KEY, newMode).catch(() => {});
  }, []);

  const isDark = useMemo(() => {
    if (mode === 'dark') return true;
    if (mode === 'light') return false;
    return systemScheme === 'dark';
  }, [mode, systemScheme]);

  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;

  const toggleTheme = useCallback(() => {
    const next: ThemeMode = isDarkRef.current ? 'light' : 'dark';
    setModeState(next);
    AsyncStorage.setItem(THEME_STORAGE_KEY, next).catch(() => {});
  }, []);

  const colors = useMemo(() => (isDark ? DarkColors : LightColors), [isDark]);

  const value = useMemo(
    () => ({
      mode,
      colors,
      isDark,
      setMode,
      toggleTheme,
    }),
    [mode, colors, isDark, setMode, toggleTheme]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextType {
  return useContext(ThemeContext);
}
