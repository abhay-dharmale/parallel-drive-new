import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  SafeAreaView,
  StatusBar,
} from 'react-native';
import { RouteProp, useNavigation, useRoute } from '@react-navigation/native';
import { RootStackParamList } from '../navigation/RootNavigator';
import { useTheme } from '../utils/theme';
import { Spacing, BorderRadius } from '../utils/tokens';
import AppIcon, { IconName } from '../components/AppIcon';

// Visual components
import TwoPointsThreadVisual from '../components/TwoPointsThreadVisual';
import StatusSheet from '../components/StatusSheet';
import NavigationHUD from '../components/NavigationHUD';
import NotificationSettingsModal from '../components/NotificationSettingsModal';
import PrivacyDisclosureModal from '../components/PrivacyDisclosureModal';
import RouteProposalModal from '../components/RouteProposalModal';
import SessionContinuationModal from '../components/SessionContinuationModal';
import ProPaywallModal from '../components/ProPaywallModal';
import DestinationModal from '../components/DestinationModal';
import DestinationCard from '../components/DestinationCard';
import IncomingBanner from '../components/IncomingBanner';
import VibeBar from '../components/VibeBar';
import WaveformSyncVisual from '../components/WaveformSyncVisual';
import SessionCodeInput from '../components/SessionCodeInput';

// Mock Screens for isolated visual review
import HomeScreen from './HomeScreen';
import SetupScreen from './SetupScreen';
import JoinScreen from './JoinScreen';
import DestinationScreen from './DestinationScreen';
import ActiveDriveScreen from './ActiveDriveScreen';
import MusicTab from '../components/MusicTab';
import {
  FIXTURE_USER_ABHAY,
  FIXTURE_PARTNER_RIYA,
  FIXTURE_LONAVALA_RESULTS,
  FIXTURE_LONAVALA_SELECTED,
  FIXTURE_AUDIUS_SONGS,
  FIXTURE_SPOTIFY_SONGS,
  FIXTURE_YOUTUBE_SONGS,
  FIXTURE_ACTIVE_SONG_GOLDEN_HOUR,
  FIXTURE_NAV_ROUTE,
} from './visualReviewFixtures';

export interface VisualScreenItem {
  id: string;
  number: string;
  title: string;
  theme: 'light' | 'dark';
  category: 'primary' | 'modal' | 'overlay';
}

export const VISUAL_SCREENS: VisualScreenItem[] = [
  { id: '01-welcome-light', number: '01', title: 'Welcome / Home', theme: 'light', category: 'primary' },
  { id: '02-name-entry-light', number: '02', title: 'Name entry', theme: 'light', category: 'primary' },
  { id: '03-join-empty-light', number: '03', title: 'Join code — empty state', theme: 'light', category: 'primary' },
  { id: '04-join-prefilled-light', number: '04', title: 'Join code — prefilled state', theme: 'light', category: 'primary' },
  { id: '05-destination-empty-light', number: '05', title: 'Destination search — empty', theme: 'light', category: 'primary' },
  { id: '06-destination-results-light', number: '06', title: 'Destination search — results', theme: 'light', category: 'primary' },
  { id: '07-destination-selected-light', number: '07', title: 'Destination — selected state', theme: 'light', category: 'primary' },
  { id: '08-drive-waiting-light', number: '08', title: 'Drive waiting', theme: 'light', category: 'primary' },
  { id: '09-drive-live-dark', number: '09', title: 'Drive live / connected', theme: 'dark', category: 'primary' },
  { id: '10-music-audius-light', number: '10', title: 'Music screen — Audius', theme: 'light', category: 'primary' },
  { id: '11-music-spotify-light', number: '11', title: 'Music screen — Spotify', theme: 'light', category: 'primary' },
  { id: '12-music-youtube-light', number: '12', title: 'Music screen — YouTube', theme: 'light', category: 'primary' },
  { id: '13-music-player-dark', number: '13', title: 'Music screen — active player', theme: 'dark', category: 'primary' },
  { id: '14-navigation-dark', number: '14', title: 'Navigation HUD', theme: 'dark', category: 'primary' },
  { id: '15-status-sheet-dark', number: '15', title: 'Status sheet (dark)', theme: 'dark', category: 'modal' },
  { id: '16-status-sheet-light', number: '16', title: 'Status sheet (light)', theme: 'light', category: 'modal' },
  { id: '17-vibe-options-dark', number: '17', title: 'Vibe options / Quick vibes', theme: 'dark', category: 'modal' },
  { id: '18-notification-settings-dark', number: '18', title: 'Notification settings (dark)', theme: 'dark', category: 'modal' },
  { id: '19-notification-settings-light', number: '19', title: 'Notification settings (light)', theme: 'light', category: 'modal' },
  { id: '20-privacy-disclosure-light', number: '20', title: 'Privacy disclosure (light)', theme: 'light', category: 'modal' },
  { id: '21-privacy-disclosure-dark', number: '21', title: 'Privacy disclosure (dark)', theme: 'dark', category: 'modal' },
  { id: '22-route-proposal-dark', number: '22', title: 'Route proposal modal', theme: 'dark', category: 'modal' },
  { id: '23-session-continuation-dark', number: '23', title: 'Session continuation modal', theme: 'dark', category: 'modal' },
  { id: '24-pro-paywall-dark', number: '24', title: 'Pro paywall modal (dark)', theme: 'dark', category: 'modal' },
  { id: '25-pro-paywall-light', number: '25', title: 'Pro paywall modal (light)', theme: 'light', category: 'modal' },
  { id: '26-incoming-banner-dark', number: '26', title: 'Incoming banner overlay', theme: 'dark', category: 'overlay' },
  { id: '27-destination-modal-light', number: '27', title: 'Destination modal (light)', theme: 'light', category: 'modal' },
  { id: '28-destination-card-preview', number: '28', title: 'Destination card & route preview', theme: 'light', category: 'overlay' },
  { id: '29-welcome-dark', number: '29', title: 'Welcome / Home (dark)', theme: 'dark', category: 'primary' },
  { id: '30-drive-waiting-dark', number: '30', title: 'Drive waiting (dark)', theme: 'dark', category: 'primary' },
];

export default function VisualReviewScreen(): React.ReactElement {
  const route = useRoute<RouteProp<RootStackParamList, 'VisualReview'>>();
  const navigation = useNavigation<any>();
  const { colors, setMode, isDark } = useTheme();

  const resolveScreenId = (paramVal?: string): string => {
    if (!paramVal) return '01-welcome-light';
    const val = paramVal.trim();
    const found = VISUAL_SCREENS.find(
      (s) =>
        s.id.toLowerCase() === val.toLowerCase() ||
        s.number === val ||
        s.id.startsWith(val)
    );
    return found ? found.id : '01-welcome-light';
  };

  const currentParam = route.params?.screenId || (route.params as any)?.screen;
  const [activeScreenId, setActiveScreenId] = useState<string>(resolveScreenId(currentParam));

  useEffect(() => {
    const param = route.params?.screenId || (route.params as any)?.screen;
    if (param) {
      setActiveScreenId(resolveScreenId(param));
    }
  }, [route.params?.screenId, (route.params as any)?.screen]);

  const activeItem = useMemo(() => {
    return VISUAL_SCREENS.find((s) => s.id === activeScreenId) || VISUAL_SCREENS[0];
  }, [activeScreenId]);

  // Sync theme mode with the screen specification
  useEffect(() => {
    if (activeItem.theme === 'dark' && !isDark) {
      setMode('dark');
    } else if (activeItem.theme === 'light' && isDark) {
      setMode('light');
    }
  }, [activeItem.theme, isDark, setMode]);

  const mockNavigation = useMemo(
    () => ({
      navigate: () => {},
      goBack: () => {},
      replace: () => {},
      push: () => {},
      pop: () => {},
      setParams: () => {},
    }),
    []
  );

  // Render the requested screen component with inert mock data
  const renderContent = () => {
    switch (activeItem.id) {
      case '01-welcome-light':
      case '29-welcome-dark':
        return <HomeScreen navigation={mockNavigation as any} />;

      case '02-name-entry-light':
        return (
          <SetupScreen
            navigation={mockNavigation as any}
            route={{
              key: 'setup',
              name: 'Setup',
              params: { mode: 'start', initialName: 'Abhay', autoFocus: false } as any,
            }}
          />
        );

      case '03-join-empty-light':
        return (
          <JoinScreen
            navigation={mockNavigation as any}
            route={{
              key: 'join',
              name: 'Join',
              params: { initialCode: 'KE8V', initialClipboardCode: 'KE8VFN' } as any,
            }}
          />
        );

      case '04-join-prefilled-light':
        return (
          <JoinScreen
            navigation={mockNavigation as any}
            route={{
              key: 'join',
              name: 'Join',
              params: { initialCode: 'KE8VFN', code: 'KE8VFN' },
            }}
          />
        );

      case '05-destination-empty-light':
        return (
          <DestinationScreen
            navigation={mockNavigation as any}
            route={{
              key: 'dest',
              name: 'Destination',
              params: {
                displayName: 'Abhay',
                sessionId: 'sess-123',
                mode: 'start',
                initialQuery: '',
                initialResults: [],
              } as any,
            }}
          />
        );

      case '06-destination-results-light':
        return (
          <DestinationScreen
            navigation={mockNavigation as any}
            route={{
              key: 'dest',
              name: 'Destination',
              params: {
                displayName: 'Abhay',
                sessionId: 'sess-123',
                mode: 'start',
                initialQuery: 'Lonavala',
                initialResults: FIXTURE_LONAVALA_RESULTS,
                initialSelected: null,
              } as any,
            }}
          />
        );

      case '07-destination-selected-light':
        return (
          <DestinationScreen
            navigation={mockNavigation as any}
            route={{
              key: 'dest',
              name: 'Destination',
              params: {
                displayName: 'Abhay',
                sessionId: 'sess-123',
                mode: 'start',
                initialQuery: 'Lonavala',
                initialResults: FIXTURE_LONAVALA_RESULTS,
                initialSelected: FIXTURE_LONAVALA_SELECTED,
              } as any,
            }}
          />
        );

      case '08-drive-waiting-light':
      case '30-drive-waiting-dark':
        return (
          <ActiveDriveScreen
            navigation={mockNavigation as any}
            previewOverrides={{ forceConnected: false }}
          />
        );

      case '09-drive-live-dark':
        return (
          <ActiveDriveScreen
            navigation={mockNavigation as any}
            previewOverrides={{
              forceConnected: true,
              partnerName: 'Riya',
              distanceMeters: 1200,
              bearingDegrees: 45,
              elapsedSeconds: 18,
              destinationName: 'Lonavala',
              myEtaMinutes: 42,
              partnerEtaMinutes: 38,
            }}
          />
        );

      case '10-music-audius-light':
        return (
          <SafeAreaView style={{ flex: 1, backgroundColor: colors.background }}>
            <MusicTab
              previewOverrides={{
                initialSource: 'audius',
                previewResults: FIXTURE_AUDIUS_SONGS,
              }}
            />
          </SafeAreaView>
        );

      case '11-music-spotify-light':
        return (
          <SafeAreaView style={{ flex: 1, backgroundColor: colors.background }}>
            <MusicTab
              previewOverrides={{
                initialSource: 'spotify',
                previewResults: FIXTURE_SPOTIFY_SONGS,
              }}
            />
          </SafeAreaView>
        );

      case '12-music-youtube-light':
        return (
          <SafeAreaView style={{ flex: 1, backgroundColor: colors.background }}>
            <MusicTab
              previewOverrides={{
                initialSource: 'youtube',
                previewResults: FIXTURE_YOUTUBE_SONGS,
              }}
            />
          </SafeAreaView>
        );

      case '13-music-player-dark':
        return (
          <SafeAreaView style={{ flex: 1, backgroundColor: colors.background }}>
            <MusicTab
              previewOverrides={{
                initialSource: 'youtube',
                previewCurrentSong: FIXTURE_ACTIVE_SONG_GOLDEN_HOUR,
                previewIsPlaying: true,
                previewSyncStatus: 'synced',
                previewProgressMs: 16000,
                previewDurationMs: 209000,
                previewPartnerName: 'Riya',
              }}
            />
          </SafeAreaView>
        );

      case '14-navigation-dark':
        return (
          <NavigationHUD
            visible={true}
            isPreview={true}
            onClose={() => {}}
            destination={{
              name: 'Lonavala Viewpoint',
              latitude: 18.7557,
              longitude: 73.4091,
            }}
            initialRoute={FIXTURE_NAV_ROUTE}
          />
        );

      case '15-status-sheet-dark':
      case '16-status-sheet-light':
        return (
          <View style={{ flex: 1, backgroundColor: colors.background }}>
            <ActiveDriveScreen
              navigation={mockNavigation as any}
              previewOverrides={{
                forceConnected: true,
                partnerName: 'Riya',
                distanceMeters: 1200,
                bearingDegrees: 45,
                elapsedSeconds: 18,
                destinationName: 'Lonavala',
                myEtaMinutes: 42,
                partnerEtaMinutes: 38,
              }}
            />
            <StatusSheet
              visible={true}
              onClose={() => {}}
              partnerName="Riya"
              initialSelectedId="jamming"
            />
          </View>
        );

      case '17-vibe-options-dark':
        return (
          <View style={{ flex: 1, backgroundColor: colors.background, justifyContent: 'center' }}>
            <ActiveDriveScreen
              navigation={mockNavigation as any}
              previewOverrides={{
                forceConnected: true,
                partnerName: 'Riya',
                distanceMeters: 1200,
                bearingDegrees: 45,
              }}
            />
            <VibeBar initialExpanded={true} />
          </View>
        );

      case '18-notification-settings-dark':
      case '19-notification-settings-light':
        return (
          <View style={{ flex: 1, backgroundColor: colors.background }}>
            <ActiveDriveScreen navigation={mockNavigation as any} />
            <NotificationSettingsModal visible={true} onClose={() => {}} />
          </View>
        );

      case '20-privacy-disclosure-light':
      case '21-privacy-disclosure-dark':
        return (
          <View style={{ flex: 1, backgroundColor: colors.background }}>
            <HomeScreen navigation={mockNavigation as any} />
            <PrivacyDisclosureModal visible={true} onAcknowledge={() => {}} />
          </View>
        );

      case '22-route-proposal-dark':
        return (
          <View style={{ flex: 1, backgroundColor: colors.background }}>
            <ActiveDriveScreen navigation={mockNavigation as any} />
            <RouteProposalModal
              visible={true}
              proposal={{
                id: 'prop-1',
                proposerId: 'user-2',
                proposerName: 'Riya',
                destinationName: 'Lonavala Tiger Point',
                routeSummary: {
                  distanceMeters: 46800,
                  durationSeconds: 3240,
                  deltaDurationSeconds: 720,
                  deltaDistanceMeters: 8400,
                },
              }}
              onAccept={() => {}}
              onReject={() => {}}
            />
          </View>
        );

      case '23-session-continuation-dark':
        return (
          <View style={{ flex: 1, backgroundColor: colors.background }}>
            <ActiveDriveScreen navigation={mockNavigation as any} />
            <SessionContinuationModal
              visible={true}
              isHost={true}
              remainingMs={28 * 60_000}
              onDecision={() => {}}
              onDismiss={() => {}}
            />
          </View>
        );

      case '24-pro-paywall-dark':
      case '25-pro-paywall-light':
        return (
          <View style={{ flex: 1, backgroundColor: colors.background }}>
            <MusicTab />
            <ProPaywallModal visible={true} onClose={() => {}} onSuccess={() => {}} />
          </View>
        );

      case '26-incoming-banner-dark':
        return (
          <View style={{ flex: 1, backgroundColor: colors.background }}>
            <ActiveDriveScreen navigation={mockNavigation as any} />
            <IncomingBanner
              event={{
                id: 'ev-1',
                type: 'vibe_sent',
                data: { userName: 'Riya', vibeEmoji: '🎶' },
                timestamp: Date.now(),
              }}
              onDismiss={() => {}}
            />
          </View>
        );

      case '27-destination-modal-light':
        return (
          <View style={{ flex: 1, backgroundColor: colors.background }}>
            <ActiveDriveScreen navigation={mockNavigation as any} />
            <DestinationModal
              isOpen={true}
              onClose={() => {}}
              onSelect={() => {}}
              onClear={() => {}}
              currentDestination={{ name: 'Lonavala', lat: 18.75, lng: 73.41 }}
            />
          </View>
        );

      case '28-destination-card-preview':
        return (
          <SafeAreaView style={{ flex: 1, backgroundColor: colors.background, padding: 16 }}>
            <DestinationCard
              destination={{ name: 'Lonavala Viewpoint', lat: 18.7557, lng: 73.4091 }}
              roadRoute={{ distanceMeters: 38400, durationSeconds: 2520 }}
              onClearPress={() => {}}
              onChangePress={() => {}}
            />
          </SafeAreaView>
        );

      default:
        return <HomeScreen navigation={mockNavigation as any} />;
    }
  };

  return (
    <View style={styles.container} key={activeItem.id}>
      <StatusBar
        barStyle={isDark ? 'light-content' : 'dark-content'}
        backgroundColor={colors.background}
      />
      {renderContent()}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});
