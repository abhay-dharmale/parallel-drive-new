import React from 'react';
import { View, Text, StyleSheet } from 'react-native';
import BrandLogo from './BrandLogo';
import { Colors, Typography } from '../utils/tokens';

interface Props {
  message?: string;
}

export default function LoadingScreen({ message = 'Getting things ready…' }: Props): React.ReactElement {
  return (
    <View style={styles.container}>
      <BrandLogo size={82} animated showWordmark />
      <Text style={styles.message}>{message}</Text>
      <View style={styles.progressTrack}>
        <View style={styles.progressFill} />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.background,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
  },
  message: {
    ...Typography.bodyMd,
    color: Colors.onSurfaceVariant,
    marginTop: 28,
  },
  progressTrack: {
    width: 84,
    height: 4,
    marginTop: 14,
    borderRadius: 4,
    backgroundColor: Colors.surfaceContainer,
    overflow: 'hidden',
  },
  progressFill: {
    width: '55%',
    height: '100%',
    borderRadius: 4,
    backgroundColor: Colors.secondary,
  },
});
