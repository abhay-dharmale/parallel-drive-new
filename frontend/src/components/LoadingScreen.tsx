import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import BrandLogo from './BrandLogo';
import { Typography } from '../utils/tokens';
import { useTheme } from '../utils/theme';

interface Props {
  message?: string;
}

export default function LoadingScreen({ message = 'Getting things ready…' }: Props): React.ReactElement {
  const { colors, isDark } = useTheme();

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      <BrandLogo size={82} animated showWordmark />
      <Text style={[styles.message, { color: colors.textSecondary }]}>{message}</Text>
      <View style={[styles.progressTrack, { backgroundColor: isDark ? colors.surfaceContainerHigh : colors.surfaceContainer }]}>
        <View style={[styles.progressFill, { backgroundColor: colors.cobalt }]} />
      </View>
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
  message: {
    ...Typography.bodyMd,
    marginTop: 28,
  },
  progressTrack: {
    width: 84,
    height: 4,
    marginTop: 14,
    borderRadius: 4,
    overflow: 'hidden',
  },
  progressFill: {
    width: '55%',
    height: '100%',
    borderRadius: 4,
  },
});
