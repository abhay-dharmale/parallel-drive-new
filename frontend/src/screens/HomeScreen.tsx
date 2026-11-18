import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useIsFocused } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import TwoPointsThreadVisual from '../components/TwoPointsThreadVisual';
import PrivacyDisclosureModal, {
  PRIVACY_STORAGE_KEY,
} from '../components/PrivacyDisclosureModal';
import AppIcon from '../components/AppIcon';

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
      <View style={styles.content}>
        {/* Top 2027 Hero Diagram: Two points, one thread */}
        <View style={styles.heroVisualContainer}>
          <TwoPointsThreadVisual
            mode="hero"
            isDark={isDark}
            size={280}
          />
        </View>

        {/* Middle Typography */}
        <View style={styles.heroCopy}>
          <Text
            style={[
              styles.headline,
              { color: colors.onBackground },
            ]}
          >
            {'Drive together.\nStay private.'}
          </Text>
          <Text
            style={[
              styles.subtitle,
              { color: colors.onSurfaceVariant },
            ]}
          >
            See how far and which way. Never exactly where.
          </Text>
        </View>

        {/* Bottom Actions (Bottom 40% reachability) */}
        <View style={styles.actions}>
          <TouchableOpacity
            onPress={() => navigation.navigate('Setup', { mode: 'start' })}
            activeOpacity={0.88}
            style={[
              styles.primaryButton,
              {
                backgroundColor: isDark ? colors.surfaceContainerHighest : '#0A1230',
                shadowColor: isDark ? '#4D74FF' : '#0A1230',
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel="Start a drive"
          >
            <Text
              style={[
                styles.primaryText,
                { color: isDark ? '#EEF2FF' : '#FFFFFF' },
              ]}
            >
              Start a drive
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            onPress={() => navigation.navigate('Setup', { mode: 'join' })}
            activeOpacity={0.7}
            style={styles.secondaryButton}
            accessibilityRole="button"
            accessibilityLabel="Join with a code"
          >
            <Text
              style={[
                styles.secondaryText,
                { color: isDark ? colors.primary : colors.primary },
              ]}
            >
              Join with a code
            </Text>
          </TouchableOpacity>

          {/* Privacy Footnote */}
          <TouchableOpacity
            onPress={() => setPrivacyModalVisible(true)}
            activeOpacity={0.7}
            style={[styles.privacyLink, { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' }]}
            accessibilityRole="button"
            accessibilityLabel="Your exact location is never shown to your partner. View privacy terms."
          >
            <AppIcon name="privacy" size={14} color={colors.onSurfaceVariant} style={{ marginRight: 6 }} />
            <Text style={[styles.privacyNote, { color: colors.onSurfaceVariant }]}>
              Exact location is never shared with partner ·{' '}
              <Text style={styles.privacyUnderline}>Privacy</Text>
            </Text>
          </TouchableOpacity>
        </View>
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
  content: {
    flex: 1,
    paddingHorizontal: 26,
    justifyContent: 'space-between',
    paddingTop: Spacing.xl,
    paddingBottom: Spacing.lg,
  },
  heroVisualContainer: {
    flex: 1.2,
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: Spacing.sm,
  },
  heroCopy: {
    flex: 0.9,
    justifyContent: 'center',
    paddingBottom: Spacing.md,
  },
  headline: {
    ...Typography.welcomeHeadline,
    marginBottom: Spacing.md,
  },
  subtitle: {
    ...Typography.body2027,
    maxWidth: 320,
    lineHeight: 26,
  },
  actions: {
    gap: Spacing.sm,
    paddingBottom: Spacing.sm,
  },
  primaryButton: {
    height: 58,
    borderRadius: BorderRadius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.15,
    shadowRadius: 16,
    elevation: 3,
  },
  primaryText: {
    fontSize: 18,
    fontWeight: '600',
    letterSpacing: -0.3,
  },
  secondaryButton: {
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  secondaryText: {
    fontSize: 16,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
  privacyLink: {
    alignItems: 'center',
    paddingVertical: Spacing.xs,
  },
  privacyNote: {
    fontSize: 13,
    letterSpacing: -0.1,
    textAlign: 'center',
  },
  privacyUnderline: {
    textDecorationLine: 'underline',
    fontWeight: '500',
  },
});
