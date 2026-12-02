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
import { View, Text, StyleSheet, Dimensions, ActivityIndicator } from 'react-native';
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
// controls: false — the iframe's native controls were a SECOND control
// surface that bypassed the app entirely and desynced it (native pause
// changed the player but not the app's play prop, after which the app's
// own pause could never stop playback). The app transport is now the
// only control surface in both audio and video modes.
const YOUTUBE_PLAYER_PARAMS = Object.freeze({
  preventFullScreen: false,
  modestbranding: true,
  rel: false,
  controls: false,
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
  const [hasEmbedError, setHasEmbedError] = useState(false);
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
      setHasEmbedError(false);
      setActiveVideoId(targetVideoId);
    }
  }, [targetVideoId, activeVideoId]);

  // NOTE: there is deliberately NO effect mirroring app isPlaying into
  // playerPlayState. That mirror was a second writer of the play prop:
  // when it and the bridge disagreed with the iframe's real state, every
  // app play/pause became a no-op (the prop only acts on transitions).
  // The bridge — driven by YouTubeProvider — is the ONLY writer now, and
  // app state follows the player via state-change events.

  // The video this host first mounted with — onReady may only confirm a
  // pending cue for THIS video (the player is ready with it loaded); a
  // cue for a later video must wait for its real 'cued' state.
  const initialVideoIdRef = useRef(targetVideoId);

  // Trigger playback when iframe finishes loading or cueing a new video
  // while play is intended (per the provider's desired state). The pulse
  // (false → true) manufactures the prop transition the iframe needs
  // when a play command was issued while the prop already read true.
  const reassertPlayIfIntended = useCallback(() => {
    if (youtubeProvider.isPlayDesired()) {
      setPlayerPlayState(false);
      setTimeout(() => setPlayerPlayState(true), 60);
    }
  }, []);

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

          // Honest timeout: previously this resolved TRUE after 3s even if
          // nothing had cued, so "ready" was fictional and the scheduled
          // sync start fired into a still-loading (or ad-playing) player.
          // Now the cue only resolves true on a real 'cued' state (see
          // onChangeState), and a timeout is a genuine failure.
          const timeoutId = setTimeout(() => {
            if (pendingCueRef.current?.generation === gen) {
              pendingCueRef.current = null;
              resolve(false);
            }
          }, 8000);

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
    setHasEmbedError(false);
    // Only the initially-mounted video is actually loaded at onReady —
    // resolving a pending cue for any other video here would declare
    // readiness for a video that hasn't cued yet.
    if (pendingCueRef.current && pendingCueRef.current.videoId === initialVideoIdRef.current) {
      clearTimeout(pendingCueRef.current.timeoutId);
      pendingCueRef.current.resolve(true);
      pendingCueRef.current = null;
    }
    reassertPlayIfIntended();
  }, [reassertPlayIfIntended]);

  const onChangeState = useCallback((state: string) => {
    youtubeProvider.onPlayerStateChange(state as YouTubePlayerState);
    if (state === 'playing' || state === 'buffering') {
      setHasEmbedError(false);
    }
    if (state === 'video cued' || state === 'cued') {
      reassertPlayIfIntended();
      // Only a genuine 'cued' state confirms a pending cue — previously
      // ANY state change (including buffering of the previous video)
      // resolved it, so readiness was declared before the video existed.
      if (pendingCueRef.current) {
        clearTimeout(pendingCueRef.current.timeoutId);
        pendingCueRef.current.resolve(true);
        pendingCueRef.current = null;
      }
    }
  }, [reassertPlayIfIntended]);

  const onError = useCallback((error?: string) => {
    const resolvedError = error || 'embed_restricted';
    console.warn('[YouTubePlayerHost] Player error:', resolvedError);
    setHasEmbedError(true);
    youtubeProvider.onPlayerError(resolvedError);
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
            opacity: isIframeReady && !hasEmbedError ? 0.99 : 0,
          }}
          webViewProps={{
            androidLayerType: 'hardware',
            mediaPlaybackRequiresUserAction: false,
            allowsInlineMediaPlayback: true,
          }}
        />
        {!collapsed && (hasEmbedError || !isIframeReady) && (
          <View style={styles.statusOverlay} pointerEvents="none">
            {hasEmbedError ? (
              <Text style={styles.statusOverlayText}>
                Embed blocked for this video · Try another result or switch to Audio Flow
              </Text>
            ) : (
              <>
                <ActivityIndicator size="small" color="#FFFFFF" style={{ marginBottom: 8 }} />
                <Text style={styles.statusOverlayText}>Loading video stream...</Text>
              </>
            )}
          </View>
        )}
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
  statusOverlay: {
    ...StyleSheet.absoluteFillObject,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 20,
    backgroundColor: 'rgba(10, 18, 42, 0.52)',
  },
  statusOverlayText: {
    color: 'rgba(255, 255, 255, 0.9)',
    fontSize: 12,
    fontWeight: '600',
    textAlign: 'center',
    lineHeight: 17,
  },
  collapsedStyle: {
    position: 'absolute',
    opacity: 0,
    pointerEvents: 'none',
    zIndex: -1,
  },
});
