import React, { useMemo } from 'react';
import { View, StyleProp, ViewStyle } from 'react-native';
import { SvgXml } from 'react-native-svg';
import { useTheme } from '../utils/theme';
import { ICON_REGISTRY, IconName } from './iconRegistry';

export type { IconName };

export interface AppIconProps {
  /** Icon identifier from the 76-icon Parallel Drive 2027 icon pack */
  name: IconName;
  /** Size in pixels (default: 24). Common sizes: 16, 20, 24, 28, 32 */
  size?: number;
  /** Explicit theme override ('light' | 'dark'). Defaults to current theme from useTheme() */
  theme?: 'light' | 'dark';
  /** Optional stroke color tint. If omitted, uses the icon pack's built-in token stroke */
  color?: string;
  /** Optional stroke-width override (default: 1.7px) */
  strokeWidth?: number;
  /** Optional container style */
  style?: StyleProp<ViewStyle>;
  /** Accessibility label for screen readers. Defaults to icon manifest label */
  accessibilityLabel?: string;
}

/**
 * AppIcon — Universal icon component for Parallel Drive.
 * Renders verified 2027 vector SVG icons in light/dark variants with exact 24x24 viewBox,
 * 1.7px rounded stroke, and proper semantic theme mapping.
 */
export default function AppIcon({
  name,
  size = 24,
  theme,
  color,
  strokeWidth,
  style,
  accessibilityLabel,
}: AppIconProps): React.ReactElement | null {
  const { isDark } = useTheme();
  const activeTheme = theme ?? (isDark ? 'dark' : 'light');

  const def = ICON_REGISTRY[name];
  if (!def) {
    if (__DEV__) {
      console.warn(`[AppIcon] Unknown icon name: "${name}"`);
    }
    return null;
  }

  const rawSvg = activeTheme === 'dark' ? def.dark : def.light;

  const processedSvg = useMemo(() => {
    let svg = rawSvg;

    // Apply color tint to primary stroke if explicitly requested
    if (color) {
      if (activeTheme === 'dark') {
        svg = svg.replace(/stroke="#EEF2FF"/g, `stroke="${color}"`);
      } else {
        svg = svg.replace(/stroke="#0A1230"/g, `stroke="${color}"`);
      }
    }

    // Apply strokeWidth override if explicitly requested
    if (typeof strokeWidth === 'number') {
      svg = svg.replace(/stroke-width="1\.7"/g, `stroke-width="${strokeWidth}"`);
    }

    return svg;
  }, [rawSvg, color, activeTheme, strokeWidth]);

  return (
    <View
      style={[{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }, style]}
      accessible={true}
      accessibilityRole="image"
      accessibilityLabel={accessibilityLabel || def.label}
    >
      <SvgXml
        xml={processedSvg}
        width={size}
        height={size}
      />
    </View>
  );
}
