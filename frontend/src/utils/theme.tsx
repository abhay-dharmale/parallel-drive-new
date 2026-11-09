import React, { createContext, useContext, useState, useEffect, useMemo, useCallback } from 'react';
import { useColorScheme } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

export type ThemeMode = 'light' | 'dark' | 'system';

export interface ThemeColors {
  primary: string;
  primaryContainer: string;
  secondary: string;
  secondaryContainer: string;
  tertiary: string;

  background: string;
  surface: string;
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

  cardBg: string;
  tabBarBg: string;
  inputBg: string;
  divider: string;
  badgeBg: string;
  isDark: boolean;
}

export const LightColors: ThemeColors = {
  primary: '#00288E',
  primaryContainer: '#1E40AF',
  secondary: '#0058BE',
  secondaryContainer: '#2170E4',
  tertiary: '#00563A',

  background: '#FAF8FF',
  surface: '#FAF8FF',
  surfaceContainerLowest: '#FFFFFF',
  surfaceContainerLow: '#F2F3FF',
  surfaceContainer: '#EAEDFF',
  surfaceContainerHigh: '#E2E7FF',
  surfaceContainerHighest: '#DAE2FD',

  onBackground: '#131B2E',
  onSurface: '#131B2E',
  onSurfaceVariant: '#444653',
  onPrimary: '#FFFFFF',
  onSecondary: '#FFFFFF',

  outline: '#757684',
  outlineVariant: '#C4C5D5',

  error: '#BA1A1A',
  errorContainer: '#FFDAD6',
  onError: '#FFFFFF',

  cardBg: '#FFFFFF',
  tabBarBg: '#FFFFFF',
  inputBg: '#F2F3FF',
  divider: '#EAEDFF',
  badgeBg: '#DDE1FF',
  isDark: false,
};

export const DarkColors: ThemeColors = {
  primary: '#4B88FF',
  primaryContainer: '#1E40AF',
  secondary: '#73A8FF',
  secondaryContainer: '#0F2C69',
  tertiary: '#4EDEA3',

  background: '#0B0F19',
  surface: '#111726',
  surfaceContainerLowest: '#161E31',
  surfaceContainerLow: '#1A2338',
  surfaceContainer: '#212C45',
  surfaceContainerHigh: '#2B3754',
  surfaceContainerHighest: '#364364',

  onBackground: '#F0F3FC',
  onSurface: '#F0F3FC',
  onSurfaceVariant: '#A4B0C9',
  onPrimary: '#FFFFFF',
  onSecondary: '#FFFFFF',

  outline: '#5E6B87',
  outlineVariant: '#353F57',

  error: '#FF6B6B',
  errorContainer: '#4D1414',
  onError: '#FFFFFF',

  cardBg: '#161E31',
  tabBarBg: '#111726',
  inputBg: '#1A2338',
  divider: '#212C45',
  badgeBg: '#1E40AF',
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

  const toggleTheme = useCallback(() => {
    const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
    setModeState((current) => {
      // Toggle based on what the user is actually experiencing right now
      const isCurrentlyDark = current === 'dark' || (current === 'system' && systemScheme === 'dark');
      const next: ThemeMode = isCurrentlyDark ? 'light' : 'dark';
      AsyncStorage.setItem(THEME_STORAGE_KEY, next).catch(() => {});
      requestAnimationFrame(() => {
        const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - start;
        console.log(`[theme] Switched to ${next} in ${elapsed.toFixed(1)}ms`);
      });
      return next;
    });
  }, [systemScheme]);

  const isDark = useMemo(() => {
    if (mode === 'dark') return true;
    if (mode === 'light') return false;
    return systemScheme === 'dark';
  }, [mode, systemScheme]);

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
