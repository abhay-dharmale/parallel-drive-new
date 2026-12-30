import React, { useState, useEffect } from 'react';
import {
  View,
  ScrollView,
  Text,
  StyleSheet,
  Pressable,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useIsFocused } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Typography, Spacing } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import TwoPointsThreadVisual from '../components/TwoPointsThreadVisual';
import PrivacyDisclosureModal, {
  PRIVACY_STORAGE_KEY,
} from '../components/PrivacyDisclosureModal';
import AppIcon from '../components/AppIcon';
import AppButton from '../components/AppButton';
import AboutModal from '../components/AboutModal';
import { warmUpBackendAndAuth } from '../services/supabaseClient';
import { useTapGuard } from '../hooks/useTapGuard';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'Home'>;
};

export default function HomeScreen({ navigation }: Props): React.ReactElement {
  const { colors, isDark, toggleTheme } = useTheme();
  const isFocused = useIsFocused();
  const [privacyModalVisible, setPrivacyModalVisible] = useState(false);
  // The drawing takes the room the words and buttons leave; on a
  // short phone or with big text it shrinks, then steps aside.
  const [heroSize, setHeroSize] = useState(280);
  const [aboutModalVisible, setAboutModalVisible] = useState(false);
  // PR-4: one navigation per tap burst — a double-tap used to stack
  // two Setup screens (and two create flows behind them).
  const navGuard = useTapGuard();
  const goSetup = (mode: 'start' | 'join') => {
    if (!navGuard.tryAcquire('home-setup', 600)) return;
    navigation.navigate('Setup', { mode });
  };

  useEffect(() => {
    warmUpBackendAndAuth();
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
      {/* Top Bar with Consistent Theme Toggle */}
      <View style={styles.topBar}>
        <View style={{ flex: 1 }} />
        <Pressable
          onPress={toggleTheme}
          style={({ pressed }) => [
            styles.themeToggleBtn,
            {
              backgroundColor: isDark ? colors.surfaceContainer : colors.surface,
              borderColor: colors.borderDefault,
              opacity: pressed ? 0.75 : 1,
            },
          ]}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={`Switch to ${isDark ? 'light' : 'dark'} mode`}
        >
          <AppIcon
            name="theme"
            size={20}
            color={colors.textPrimary}
          />
        </Pressable>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        {/* Top 2027 Hero Diagram: Two points, one thread */}
        <View
          style={styles.heroVisualContainer}
          onLayout={(e) => setHeroSize(Math.min(280, Math.floor(e.nativeEvent.layout.height)))}
        >
          {heroSize >= 120 && (
            <View style={styles.heroArt}>
              <TwoPointsThreadVisual mode="hero" isDark={isDark} size={heroSize} />
            </View>
          )}
        </View>

        {/* Middle Typography */}
        <View style={styles.heroCopy}>
          <Text
            style={[
              Typography.welcomeHeadline,
              { color: colors.textPrimary, marginBottom: Spacing.md },
            ]}
          >
            {'Drive together.\nStay private.'}
          </Text>
          <Text
            style={[
              Typography.body2027,
              { color: colors.textSecondary, maxWidth: 320, lineHeight: 26 },
            ]}
          >
            See how far and which way — together, live.
          </Text>
        </View>

        {/* Bottom Actions */}
        <View style={styles.actions}>
          <AppButton
            title="Start a drive"
            size="lg"
            variant="primary"
            fullWidth
            disabled={navGuard.isBusy('home-setup')}
            onPress={() => goSetup('start')}
            style={styles.primaryActionButton}
            accessibilityLabel="Start a drive"
          />

          <AppButton
            title="Join with a code"
            size="md"
            variant="ghost"
            fullWidth
            disabled={navGuard.isBusy('home-setup')}
            onPress={() => goSetup('join')}
            accessibilityLabel="Join with a code"
          />

          {/* Privacy Footnote */}
          <Pressable
            onPress={() => setPrivacyModalVisible(true)}
            hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
            style={styles.privacyLink}
            accessibilityRole="button"
            accessibilityLabel="Your exact live location is shared with everyone in your drive. View privacy terms."
          >
            <AppIcon
              name="privacy"
              size={14}
              color={colors.textSecondary}
              style={{ marginRight: Spacing.xs }}
            />
            <Text style={[Typography.bodySm, { color: colors.textSecondary }]}>
              Exact location shared only with your drive group ·{' '}
              <Text style={styles.privacyUnderline}>Privacy</Text>
            </Text>
          </Pressable>

          <Pressable
            onPress={() => setAboutModalVisible(true)}
            hitSlop={{ top: 10, bottom: 10, left: 8, right: 8 }}
            style={styles.privacyLink}
            accessibilityRole="button"
            accessibilityLabel="About Parallel Drive"
          >
            <AppIcon
              name="info"
              size={14}
              color={colors.textSecondary}
              style={{ marginRight: Spacing.xs }}
            />
            <Text style={[Typography.bodySm, { color: colors.textSecondary }]}>
              <Text style={styles.privacyUnderline}>About</Text>
            </Text>
          </Pressable>
        </View>
      </ScrollView>

      <PrivacyDisclosureModal
        visible={isFocused && privacyModalVisible}
        onAcknowledge={handleAcknowledgePrivacy}
      />
      <AboutModal
        visible={isFocused && aboutModalVisible}
        onClose={() => setAboutModalVisible(false)}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  scroll: {
    flex: 1,
  },
  content: {
    flexGrow: 1,
    paddingHorizontal: 26,
    justifyContent: 'space-between',
    paddingTop: Spacing.sm,
    paddingBottom: Spacing.lg,
  },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 26,
    paddingTop: Spacing.xs,
    paddingBottom: Spacing.xs,
  },
  themeToggleBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroVisualContainer: {
    flex: 1,
  },
  // Out of the flow: inside a ScrollView the drawing would
  // otherwise claim its full height and push the buttons down.
  heroArt: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
  },
  heroCopy: {
    paddingVertical: Spacing.md,
  },
  actions: {
    gap: Spacing.sm,
    paddingBottom: Spacing.sm,
  },
  primaryActionButton: {
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.15,
    shadowRadius: 16,
    elevation: 3,
  },
  privacyLink: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: Spacing.xs,
  },
  privacyUnderline: {
    textDecorationLine: 'underline',
    fontWeight: '500',
  },
});
