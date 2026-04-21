import { Audio, AVPlaybackStatus } from 'expo-av';
import NetInfo from '@react-native-community/netinfo';

let sound: Audio.Sound | null = null;
let onStatusUpdateCallback: ((status: AVPlaybackStatus) => void) | null = null;

/**
 * Configure audio session — background playback + speaker output.
 * Call once on app start.
 */
export async function configureAudioSession(): Promise<void> {
  await Audio.setAudioModeAsync({
    allowsRecordingIOS: false,
    staysActiveInBackground: true,   // keeps playing when screen off
    playsInSilentModeIOS: true,      // plays even if silent switch on
    shouldDuckAndroid: false,
    playThroughEarpieceAndroid: false,
  });
}

/**
 * Detect network type for adaptive quality selection.
 * Uses lower quality on cellular to save data.
 */
export async function getAdaptiveQuality(): Promise<'high' | 'low'> {
  const net = await NetInfo.fetch();
  return net.type === 'cellular' ? 'low' : 'high';
}

/**
 * Load and play an audio URL.
 * Unloads any previously playing sound first.
 */
export async function playAudio(
  audioUrl: string,
  onStatusUpdate?: (status: AVPlaybackStatus) => void
): Promise<Audio.Sound> {
  // Clean up previous sound
  if (sound) {
    try {
      await sound.unloadAsync();
    } catch {
      // ignore unload errors
    }
    sound = null;
  }

  onStatusUpdateCallback = onStatusUpdate ?? null;

  const { sound: newSound } = await Audio.Sound.createAsync(
    { uri: audioUrl },
    {
      shouldPlay: true,
      progressUpdateIntervalMillis: 1000,
      volume: 1.0,
    },
    (status) => {
      onStatusUpdateCallback?.(status);
    }
  );

  sound = newSound;
  return newSound;
}

export async function pauseAudio(): Promise<void> {
  if (sound) await sound.pauseAsync();
}

export async function resumeAudio(): Promise<void> {
  if (sound) await sound.playAsync();
}

export async function seekAudio(positionMs: number): Promise<void> {
  if (sound) await sound.setPositionAsync(positionMs);
}

export async function getPosition(): Promise<number> {
  if (!sound) return 0;
  try {
    const status = await sound.getStatusAsync();
    return status.isLoaded ? status.positionMillis : 0;
  } catch {
    return 0;
  }
}

export async function getDuration(): Promise<number | null> {
  if (!sound) return null;
  try {
    const status = await sound.getStatusAsync();
    return status.isLoaded ? (status.durationMillis ?? null) : null;
  } catch {
    return null;
  }
}

export async function unloadAudio(): Promise<void> {
  if (sound) {
    try {
      await sound.unloadAsync();
    } catch {
      // ignore
    }
    sound = null;
    onStatusUpdateCallback = null;
  }
}

export function isPlaying(): boolean {
  return sound !== null;
}
