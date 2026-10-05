import React from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';

import HomeScreen from '../screens/HomeScreen';
import SetupScreen from '../screens/SetupScreen';
import JoinScreen from '../screens/JoinScreen';
import DestinationScreen from '../screens/DestinationScreen';
import ActiveDriveScreen from '../screens/ActiveDriveScreen';
import MusicSearchScreen from '../screens/MusicSearchScreen';

import { useTheme } from '../utils/theme';
import LoadingScreen from '../components/LoadingScreen';
import { useAppState } from '../context/AppContext';

export type RootStackParamList = {
  Home: undefined;
  Setup: { mode: 'start' | 'join' };
  Join: { displayName: string };
  Destination: { displayName: string; sessionId: string; mode: 'start' | 'join'; partnerName?: string };
  ActiveDrive: undefined;
  MusicSearch: undefined;
};

const Stack = createNativeStackNavigator<RootStackParamList>();

export default function RootNavigator(): React.ReactElement {
  const { authReady, user } = useAppState();
  const { colors } = useTheme();

  if (!authReady) return <LoadingScreen message="Connecting securely…" />;
  if (!user) return <LoadingScreen message="Connection unavailable — retrying…" />;

  return (
    <NavigationContainer>
      <Stack.Navigator
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: colors.background },
          animation: 'slide_from_right',
        }}
      >
        {/* Always start at Home — session state drives progression */}
        <Stack.Screen name="Home" component={HomeScreen} />
        <Stack.Screen name="Setup" component={SetupScreen} />
        <Stack.Screen name="Join" component={JoinScreen} />
        <Stack.Screen name="Destination" component={DestinationScreen} />
        <Stack.Screen name="ActiveDrive" component={ActiveDriveScreen} />
        <Stack.Screen
          name="MusicSearch"
          component={MusicSearchScreen}
          options={{
            presentation: 'modal',
            animation: 'slide_from_bottom',
          }}
        />
      </Stack.Navigator>
    </NavigationContainer>
  );
}
