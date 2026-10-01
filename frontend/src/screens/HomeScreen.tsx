import React from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Platform,
  StatusBar,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Colors, Typography, Spacing, BorderRadius, GradientCTA } from '../utils/tokens';
import BrandLogo from '../components/BrandLogo';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'Home'>;
};

export default function HomeScreen({ navigation }: Props): React.ReactElement {
  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
      {/* Background accent */}
      <View style={styles.backgroundBlob} />

      <View style={styles.content}>
        {/* Hero */}
        <View style={styles.hero}>
          <BrandLogo size={92} showWordmark={false} animated />
          <Text style={styles.eyebrow}>PARALLEL DRIVE</Text>
          <Text style={styles.tagline}>Drive together, stay private.</Text>
          <Text style={styles.description}>
            Share your proximity with a driving partner — no exact locations,
            no tracking. Just distance, direction, and vibes.
          </Text>
        </View>

        {/* Actions */}
        <View style={styles.actions}>
          <TouchableOpacity
            onPress={() => navigation.navigate('Setup', { mode: 'start' })}
            activeOpacity={0.85}
            style={styles.primaryWrapper}
            accessibilityRole="button"
            accessibilityLabel="Start a new driving session"
          >
            <LinearGradient
              colors={GradientCTA.colors}
              start={GradientCTA.start}
              end={GradientCTA.end}
              style={styles.primaryButton}
            >
              <Text style={styles.primaryText}>Start Drive</Text>
            </LinearGradient>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => navigation.navigate('Setup', { mode: 'join' })}
            activeOpacity={0.85}
            style={styles.secondaryButton}
            accessibilityRole="button"
            accessibilityLabel="Join an existing driving session"
          >
            <Text style={styles.secondaryText}>Join Drive</Text>
          </TouchableOpacity>
        </View>

        {/* Privacy note */}
        <Text style={styles.privacyNote}>
          🔒 Your exact GPS coordinates are never shared.
        </Text>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: Colors.background,
  },
  backgroundBlob: {
    position: 'absolute',
    top: -80,
    right: -60,
    width: 280,
    height: 280,
    borderRadius: 140,
    backgroundColor: Colors.surfaceContainer,
    opacity: 0.7,
  },
  content: {
    flex: 1,
    paddingHorizontal: Spacing.xl,
    justifyContent: 'space-between',
    paddingTop: Spacing.xxl,
    paddingBottom: Spacing.xl,
  },
  hero: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'flex-start',
  },
  eyebrow: {
    ...Typography.labelMd,
    color: Colors.primary,
    letterSpacing: 2,
    marginBottom: Spacing.sm,
    letterSpacing: -0.5,
  },
  tagline: {
    ...Typography.headlineMd,
    color: Colors.onBackground,
    marginBottom: Spacing.lg,
  },
  description: {
    ...Typography.bodyLg,
    color: Colors.onSurfaceVariant,
    lineHeight: 26,
    maxWidth: 320,
  },
  actions: {
    gap: Spacing.md,
    marginBottom: Spacing.xl,
  },
  primaryWrapper: {
    borderRadius: BorderRadius.xl,
    overflow: 'hidden',
  },
  primaryButton: {
    paddingVertical: Spacing.lg,
    paddingHorizontal: Spacing.xxl,
    alignItems: 'center',
    borderRadius: BorderRadius.xl,
  },
  primaryText: {
    ...Typography.titleMd,
    color: Colors.onPrimary,
    fontSize: 17,
  },
  secondaryButton: {
    paddingVertical: Spacing.lg,
    paddingHorizontal: Spacing.xxl,
    alignItems: 'center',
    borderRadius: BorderRadius.xl,
    backgroundColor: Colors.surfaceContainerHigh,
  },
  secondaryText: {
    ...Typography.titleMd,
    color: Colors.primary,
    fontSize: 17,
  },
  privacyNote: {
    ...Typography.bodySm,
    color: Colors.onSurfaceVariant,
    textAlign: 'center',
  },
});
