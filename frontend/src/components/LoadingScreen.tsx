import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import BrandLogo from './BrandLogo';
import TwoPointsThreadVisual from './TwoPointsThreadVisual';
import { Typography } from '../utils/tokens';
import { useTheme } from '../utils/theme';

interface Props {
  message?: string;
}

/**
 * Startup / connecting loader. The wait IS the brand story — two
 * drivers, one thread — so instead of a fake progress bar (the old
 * fill was a static 55% that never moved), the screen shows the
 * two-points thread visual in its waiting pulse under the logo: the
 * app is quite literally "connecting two points" while it connects.
 */
export default function LoadingScreen({ message = 'Getting things ready…' }: Props): React.ReactElement {
  const { colors, isDark } = useTheme();

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      <BrandLogo
        size={82}
        animated
        showWordmark
        textColor={colors.onBackground}
        mutedColor={colors.onSurfaceVariant}
      />
      <View style={styles.threadWrap}>
        <TwoPointsThreadVisual mode="waiting" size={170} isDark={isDark} />
      </View>
      <Text style={[styles.message, { color: colors.textSecondary }]}>{message}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
  },
  threadWrap: {
    marginTop: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  message: {
    ...Typography.bodyMd,
    marginTop: 6,
  },
});
