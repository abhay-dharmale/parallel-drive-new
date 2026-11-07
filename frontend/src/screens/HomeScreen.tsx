import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useIsFocused } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius, GradientCTA } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import BrandLogo from '../components/BrandLogo';
import PrivacyDisclosureModal, {
  PRIVACY_STORAGE_KEY,
} from '../components/PrivacyDisclosureModal';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'Home'>;
};

export default function HomeScreen({ navigation }: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const isFocused = useIsFocused();
  const [privacyModalVisible, setPrivacyModalVisible] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const acknowledged = await AsyncStorage.getItem(PRIVACY_STORAGE_KEY);
        if (acknowledged !== 'true') {
          setPrivacyModalVisible(true);
        }
      } catch {
        // Safe fallback
      }
    })();
  }, []);

  const handleAcknowledgePrivacy = async () => {
    try {
      await AsyncStorage.setItem(PRIVACY_STORAGE_KEY, 'true');
    } catch {
      // Ignore storage error
    }
    setPrivacyModalVisible(false);
  };

  return (
    <SafeAreaView
      style={[styles.container, { backgroundColor: colors.background }]}
      edges={['top', 'bottom']}
    >
      {/* Background accent */}
      <View
        style={[
          styles.backgroundBlob,
          {
            backgroundColor: isDark
              ? colors.surfaceContainer
              : colors.surfaceContainerHigh,
          },
        ]}
      />

      <View style={styles.content}>
        {/* Hero */}
        <View style={styles.hero}>
          <BrandLogo size={92} showWordmark={false} animated />
          <Text style={[styles.eyebrow, { color: colors.primary }]}>
            PARALLEL DRIVE
          </Text>
          <Text style={[styles.tagline, { color: colors.onBackground }]}>
            Drive together, stay private.
          </Text>
          <Text style={[styles.description, { color: colors.onSurfaceVariant }]}>
            Share your proximity with a driving partner — no exact locations,
            no tracking. Just distance, direction, and synchronized vibes.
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
              pointerEvents="none"
            >
              <Text style={styles.primaryText}>Start Drive</Text>
            </LinearGradient>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => navigation.navigate('Setup', { mode: 'join' })}
            activeOpacity={0.85}
            style={[
              styles.secondaryButton,
              {
                backgroundColor: isDark
                  ? colors.surfaceContainerHigh
                  : colors.surfaceContainer,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Join an existing driving session"
          >
            <Text style={[styles.secondaryText, { color: colors.primary }]}>
              Join Drive
            </Text>
          </TouchableOpacity>
        </View>

        {/* Privacy note */}
        <TouchableOpacity
          onPress={() => setPrivacyModalVisible(true)}
          activeOpacity={0.7}
          accessibilityRole="button"
          accessibilityLabel="Read privacy and data disclosure"
          hitSlop={{ top: 8, bottom: 8, left: 16, right: 16 }}
        >
          <Text style={[styles.privacyNote, { color: colors.onSurfaceVariant }]}>
            Your exact GPS coordinates are never shared.{' '}
            <Text style={{ color: colors.primary, fontWeight: '600', textDecorationLine: 'underline' }}>
              Privacy Terms
            </Text>
          </Text>
        </TouchableOpacity>
      </View>

      <PrivacyDisclosureModal
        visible={isFocused && privacyModalVisible}
        onAcknowledge={handleAcknowledgePrivacy}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  backgroundBlob: {
    position: 'absolute',
    top: -80,
    right: -60,
    width: 280,
    height: 280,
    borderRadius: 140,
    opacity: 0.5,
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
    letterSpacing: 2,
    marginBottom: Spacing.sm,
    fontWeight: '700',
  },
  tagline: {
    ...Typography.headlineMd,
    fontSize: 28,
    fontWeight: '800',
    marginBottom: Spacing.lg,
  },
  description: {
    ...Typography.bodyLg,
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
    color: '#FFFFFF',
    fontSize: 17,
    fontWeight: '700',
  },
  secondaryButton: {
    paddingVertical: Spacing.lg,
    paddingHorizontal: Spacing.xxl,
    alignItems: 'center',
    borderRadius: BorderRadius.xl,
  },
  secondaryText: {
    ...Typography.titleMd,
    fontSize: 17,
    fontWeight: '700',
  },
  privacyNote: {
    ...Typography.bodySm,
    textAlign: 'center',
  },
});
