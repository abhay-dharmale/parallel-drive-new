/**
 * YouTubePlayerHost.tsx
 *
 * Embedded official YouTube IFrame Player Host with Liquid Glass styling.
 * Connects react-native-youtube-iframe to YouTubeProvider.
 *
 * Adheres to:
 * - /design-taste-frontend-v1: Transparent liquid-glass environment, 1px inner border,
 *   subtle ambient refraction, zero harsh solid boxes.
 * - Hardware acceleration stability: Never dynamically collapse to height: 1 or offscreen -9999,
 *   preventing Android SurfaceView detachment and infinite black flashing loops.
 * - Static memoized iframe params: Guarantees the internal WebView does not re-initialize on state ticks.
 */

import React, { useRef, useEffect, useState, useCallback, memo } from 'react';
import { View, StyleSheet, Dimensions } from 'react-native';
import YoutubePlayer, { YoutubeIframeRef } from 'react-native-youtube-iframe';
import { youtubeProvider, YouTubePlayerBridge, YouTubePlayerState } from '../services/music/YouTubeProvider';
import { useAppState } from '../context/AppContext';
import { useTheme } from '../utils/theme';

interface Props {
  collapsed?: boolean;
  width?: number;
  height?: number;
}

// Frozen static parameters: Prevents react-native-youtube-iframe from recreating the WebView
const YOUTUBE_PLAYER_PARAMS = Object.freeze({
  preventFullScreen: false,
  modestbranding: true,
  rel: false,
  controls: true,
  iv_load_policy: 3,
  playsinline: 1,
});

function YouTubePlayerHostComponent({ collapsed = false, width, height }: Props): React.ReactElement | null {
  const playerRef = useRef<YoutubeIframeRef>(null);
  const { isDark } = useTheme();
  const appState = useAppState();

  const currentSong = appState.music.currentSong;
  const isPlaying = appState.music.isPlaying;

  const isYouTubeActive =
    currentSong?.source === 'youtube' || Boolean(currentSong?.youtubeVideoId);
  const targetVideoId = isYouTubeActive ? currentSong?.youtubeVideoId || currentSong?.id || '' : '';

  const [isIframeReady, setIsIframeReady] = useState(false);
  const [activeVideoId, setActiveVideoId] = useState(targetVideoId);
  const [playerPlayState, setPlayerPlayState] = useState(isPlaying);

  interface PendingCue {
    videoId: string;
    generation: number;
    resolve: (val: boolean) => void;
    reject: (err: any) => void;
    timeoutId: ReturnType<typeof setTimeout>;
  }

  const pendingCueRef = useRef<PendingCue | null>(null);

  // Clean up any pending cue on unmount
  useEffect(() => {
    return () => {
      if (pendingCueRef.current) {
        clearTimeout(pendingCueRef.current.timeoutId);
        pendingCueRef.current.resolve(false);
        pendingCueRef.current = null;
      }
    };
  }, []);

  // Sync videoId when track changes
  useEffect(() => {
    if (targetVideoId && targetVideoId !== activeVideoId) {
      setActiveVideoId(targetVideoId);
    }
  }, [targetVideoId, activeVideoId]);

  // Sync play state cleanly without thrashing
  useEffect(() => {
    setPlayerPlayState((prev) => (prev !== isPlaying ? isPlaying : prev));
  }, [isPlaying]);

  // Trigger playback when iframe finishes loading or cueing a new video while play is intended
  const reassertPlayIfIntended = useCallback(() => {
    if (isPlaying) {
      setPlayerPlayState(false);
      setTimeout(() => setPlayerPlayState(true), 60);
    }
  }, [isPlaying]);

  // Register bridge with YouTubeProvider
  useEffect(() => {
    const bridge: YouTubePlayerBridge = {
      play: async () => {
        setPlayerPlayState(true);
      },
      pause: async () => {
        setPlayerPlayState(false);
      },
      seekTo: async (seconds: number) => {
        if (playerRef.current) {
          playerRef.current.seekTo(seconds, true);
        }
      },
      getCurrentTime: async () => {
        if (playerRef.current) {
          return playerRef.current.getCurrentTime();
        }
        return 0;
      },
      getDuration: async () => {
        if (playerRef.current) {
          return playerRef.current.getDuration();
        }
        return 0;
      },
      cueVideo: async (vid: string, gen = 0) => {
        if (!vid) return false;

        if (activeVideoId === vid && isIframeReady) {
          return true;
        }

        setActiveVideoId(vid);

        if (isIframeReady) {
          return true;
        }

        return new Promise<boolean>((resolve) => {
          if (pendingCueRef.current) {
            clearTimeout(pendingCueRef.current.timeoutId);
            pendingCueRef.current.resolve(true);
          }

          const timeoutId = setTimeout(() => {
            if (pendingCueRef.current?.generation === gen) {
              pendingCueRef.current = null;
              resolve(true);
            }
          }, 3000);

          pendingCueRef.current = {
            videoId: vid,
            generation: gen,
            resolve,
            reject: () => {},
            timeoutId,
          };
        });
      },
      isReady: () => isIframeReady,
      getVideoId: () => activeVideoId,
    };

    youtubeProvider.registerBridge(bridge);
    return () => {
      youtubeProvider.registerBridge(null);
    };
  }, [isIframeReady, activeVideoId]);

  const onReady = useCallback(() => {
    setIsIframeReady(true);
    if (pendingCueRef.current) {
      clearTimeout(pendingCueRef.current.timeoutId);
      pendingCueRef.current.resolve(true);
      pendingCueRef.current = null;
    }
    reassertPlayIfIntended();
  }, [reassertPlayIfIntended]);

  const onChangeState = useCallback((state: string) => {
    youtubeProvider.onPlayerStateChange(state as YouTubePlayerState);
    if (state === 'cued') {
      reassertPlayIfIntended();
    }
    if (pendingCueRef.current) {
      clearTimeout(pendingCueRef.current.timeoutId);
      pendingCueRef.current.resolve(true);
      pendingCueRef.current = null;
    }
  }, [reassertPlayIfIntended]);

  const onError = useCallback((error: string) => {
    console.warn('[YouTubePlayerHost] Player error:', error);
    youtubeProvider.onPlayerError(error);
    if (pendingCueRef.current) {
      clearTimeout(pendingCueRef.current.timeoutId);
      pendingCueRef.current.resolve(false);
      pendingCueRef.current = null;
    }
  }, []);

  if (!isYouTubeActive || !activeVideoId) {
    return null;
  }

  const screenWidth = Dimensions.get('window').width;
  const playerWidth = width || Math.max(280, Math.min(screenWidth - 84, 380));
  const playerHeight = height || Math.round((playerWidth * 9) / 16);

  return (
    <View
      style={[
        styles.outerGlassWrapper,
        {
          borderColor: isDark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(255, 255, 255, 0.22)',
        },
        collapsed && styles.collapsedStyle,
      ]}
    >
      <View style={[styles.videoContainer, { width: playerWidth, height: playerHeight }]}>
        <YoutubePlayer
          ref={playerRef}
          height={playerHeight}
          width={playerWidth}
          play={playerPlayState}
          videoId={activeVideoId}
          onReady={onReady}
          onChangeState={onChangeState}
          onError={onError}
          initialPlayerParams={YOUTUBE_PLAYER_PARAMS}
          webViewStyle={{
            backgroundColor: 'transparent',
            opacity: isIframeReady ? 0.99 : 0,
          }}
          webViewProps={{
            androidLayerType: 'hardware',
            mediaPlaybackRequiresUserAction: false,
          }}
        />
      </View>
    </View>
  );
}

export default memo(YouTubePlayerHostComponent);

const styles = StyleSheet.create({
  outerGlassWrapper: {
    borderRadius: 20,
    overflow: 'hidden',
    alignSelf: 'center',
    marginVertical: 4,
    borderWidth: 1,
    padding: 0,
    backgroundColor: 'transparent',
    // Subtle cinematic ambient shadow
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.25,
    shadowRadius: 16,
    elevation: 3,
  },
  videoContainer: {
    borderRadius: 19,
    overflow: 'hidden',
    backgroundColor: 'transparent',
  },
  collapsedStyle: {
    position: 'absolute',
    opacity: 0,
    pointerEvents: 'none',
    zIndex: -1,
  },
});
