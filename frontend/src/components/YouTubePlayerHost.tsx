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
import { View, Text, StyleSheet, Dimensions, ActivityIndicator, Platform } from 'react-native';
import YoutubePlayer, { YoutubeIframeRef } from 'react-native-youtube-iframe';
import { youtubeProvider, YouTubePlayerBridge, YouTubePlayerState } from '../services/music/YouTubeProvider';
import { useAppSelector } from '../context/AppContext';
import { isValidYouTubeVideoId } from '../services/music/validation';
import { ytCueBudgetMs, ytReadyWindowMs } from '../services/music/youtubeTimeouts';
import { useTheme } from '../utils/theme';

interface Props {
  collapsed?: boolean;
  width?: number;
  height?: number;
  /**
   * Pre-warm: a valid trending video id to cue (play=false, never
   * autoplay) when the YouTube tab first opens, so the WebView boots
   * before the first tap and that tap takes the warm path. Ignored
   * once a real YouTube track is current.
   */
  prewarmVideoId?: string | null;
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

/**
 * Android command bridge, injected before the player page's own
 * scripts run. Verified against the installed libraries:
 *
 * - The player page (PlayerScripts.js) receives commands through
 *   `window.addEventListener('message', …)`.
 * - The library sends play/pause/mute/volume ONLY via
 *   WebView.postMessage (cue/seek/getters use injectJavaScript, which
 *   is why those always worked).
 * - react-native-webview's Android postMessage evaluates
 *   `document.dispatchEvent(new MessageEvent('message', data))` with
 *   bubbles left at its default FALSE (RNCWebViewManagerImpl.kt), so
 *   the event dies at document and never reaches the window listener.
 *   Every transport command was silently dropped on Android — the
 *   player loaded, cued and reported its duration, but could never be
 *   told to play.
 *
 * This bridge listens at document (where the event actually lands)
 * and re-dispatches the same payload on window (where the player
 * listens). Events dispatched on window do not propagate back down to
 * document, so there is no forwarding loop; genuine iframe→parent
 * messages arrive at window natively and are untouched.
 */
const MESSAGE_BRIDGE_SCRIPT = `
(function () {
  if (window.__pdMessageBridgeInstalled) return;
  window.__pdMessageBridgeInstalled = true;
  document.addEventListener('message', function (event) {
    try {
      window.dispatchEvent(new MessageEvent('message', { data: event.data }));
    } catch (e) {
      var evt = document.createEvent('MessageEvent');
      evt.initMessageEvent('message', true, true, event.data, '', '', window, null);
      window.dispatchEvent(evt);
    }
  });
})();
true;
`;

/**
 * Media Session wiring for the player page, injected on both
 * platforms (best-effort: every step is feature-checked and wrapped
 * so an unsupported WebView simply never gains a media session —
 * playback is never affected).
 *
 * Publishing a media session with metadata is what lets Android treat
 * the WebView's playback as a real media session (lock-screen / shade
 * presence, less eager background throttling of the playing page).
 * Metadata comes from the player itself — player.getVideoData() for
 * the currently cued video — so it is always the track actually in
 * the iframe, refreshed by a light poll keyed on the video id.
 *
 * The play/pause action handlers forward through the player's OWN
 * command path: a window 'message' event carrying
 * {eventName: 'playVideo' | 'pauseVideo'}, exactly what the library
 * sends for its play/pause bridge controls.
 *
 * Previous/next are deliberately NOT registered: the queue lives in
 * the app (MusicTab), and the installed library routes unknown
 * postMessage event types to an internal emitter the app cannot
 * subscribe to, so an in-page skip handler would be a button that
 * does nothing. The drive notification covers skip controls instead.
 */
const MEDIA_SESSION_SCRIPT = `
(function () {
  try {
    if (!('mediaSession' in navigator)) return;
    if (window.__pdMediaSessionInstalled) return;
    window.__pdMediaSessionInstalled = true;

    var sendPlayerCommand = function (eventName) {
      try {
        var data = JSON.stringify({ eventName: eventName });
        var evt;
        try {
          evt = new MessageEvent('message', { data: data });
        } catch (e) {
          evt = document.createEvent('MessageEvent');
          evt.initMessageEvent('message', true, true, data, '', '', window, null);
        }
        window.dispatchEvent(evt);
      } catch (e) {}
    };

    try {
      navigator.mediaSession.setActionHandler('play', function () {
        sendPlayerCommand('playVideo');
      });
      navigator.mediaSession.setActionHandler('pause', function () {
        sendPlayerCommand('pauseVideo');
      });
    } catch (e) {}

    var lastVideoId = null;
    setInterval(function () {
      try {
        if (typeof player === 'undefined' || !player) return;
        if (player.getVideoData) {
          var data = player.getVideoData() || {};
          if (data.video_id && data.video_id !== lastVideoId && data.title) {
            lastVideoId = data.video_id;
            navigator.mediaSession.metadata = new MediaMetadata({
              title: data.title,
              artist: data.author || '',
            });
          }
        }
        if (player.getPlayerState) {
          var state = player.getPlayerState();
          navigator.mediaSession.playbackState =
            state === 1 ? 'playing' : state === 2 ? 'paused' : 'none';
        }
      } catch (e) {}
    }, 1500);
  } catch (e) {}
})();
true;
`;

/**
 * The library's ref getters (getCurrentTime/getDuration) return
 * promises that resolve ONLY via a WebView postMessage reply — if the
 * injected script runs before the player object exists in the page,
 * nothing is ever posted back and the promise pends FOREVER. Every
 * consumer (position poll, getPosition, seek) inherited that hang.
 * All bridge reads therefore race a short timeout and fall back to
 * the last value the player actually reported.
 */
function withReadTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

function YouTubePlayerHostComponent({ collapsed = false, width, height, prewarmVideoId }: Props): React.ReactElement | null {
  const playerRef = useRef<YoutubeIframeRef>(null);
  const { isDark } = useTheme();
  // PR #41: narrow selectors — the WebView host must not re-render
  // on GPS/partner/position dispatches.
  const currentSong = useAppSelector((state) => state.music.currentSong);
  const isPlaying = useAppSelector((state) => state.music.isPlaying);

  const isYouTubeActive =
    currentSong?.source === 'youtube' || Boolean(currentSong?.youtubeVideoId);
  // R2-1: only a strict video ID may mount the iframe (the library
  // interpolates it into inline script on fresh mount).
  const rawTargetVideoId = isYouTubeActive ? currentSong?.youtubeVideoId || currentSong?.id || '' : '';
  const songVideoId = isValidYouTubeVideoId(rawTargetVideoId) ? rawTargetVideoId : '';
  // Pre-warm only fills the vacuum before any YouTube track is
  // current; a real track always wins and the warm iframe is reused.
  const prewarmId =
    !songVideoId && prewarmVideoId && isValidYouTubeVideoId(prewarmVideoId)
      ? prewarmVideoId
      : '';
  const targetVideoId = songVideoId || prewarmId;
  const isPrewarmOnly = !songVideoId && Boolean(prewarmId);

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

  // Ref mirrors of the two state values the bridge callbacks read:
  // the registered bridge can be a render behind the latest state, and
  // decisions made on stale copies (wrong video, not-yet-ready) were
  // one source of cues resolving for the wrong video or not at all.
  const activeVideoIdRef = useRef(targetVideoId);
  const isIframeReadyRef = useRef(false);
  const hasEverBeenReadyRef = useRef(false);
  // When the current ready window began (first target video while
  // not ready). cueVideo's budget is the REMAINING window, so cue
  // and watchdog share one cold-start clock (youtubeTimeouts).
  const readyWindowStartedAtRef = useRef<number | null>(null);
  const isPrewarmOnlyRef = useRef(false);
  isPrewarmOnlyRef.current = isPrewarmOnly;
  useEffect(() => {
    activeVideoIdRef.current = activeVideoId;
  }, [activeVideoId]);
  useEffect(() => {
    isIframeReadyRef.current = isIframeReady;
  }, [isIframeReady]);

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

  // Mirror of the play prop + the player's last REPORTED state. Commands
  // compare the two: the iframe library only acts on prop transitions,
  // so when the prop already holds the target value while the player
  // reports the opposite state, the command must manufacture a
  // transition (pulse) instead of being silently dropped.
  const playPropRef = useRef(isPlaying);
  const lastReportedStateRef = useRef<string>('');
  const lastTimeRef = useRef(0);
  const lastDurationRef = useRef(0);
  const setPlayProp = useCallback((value: boolean) => {
    playPropRef.current = value;
    setPlayerPlayState(value);
  }, []);
  const pulsePlayProp = useCallback(
    (target: boolean) => {
      setPlayProp(!target);
      setTimeout(() => setPlayProp(target), 60);
    },
    [setPlayProp]
  );

  // Trigger playback when the iframe finishes loading or cueing a
  // new video while play is intended (per the provider's desired
  // state) — but only when the player's own last report disagrees. The
  // old version pulsed unconditionally and always ended at `true`,
  // which MANUFACTURED the stuck state whenever the underlying play
  // command had been dropped.
  const reassertPlayIfIntended = useCallback(() => {
    if (youtubeProvider.isPlayDesired() && lastReportedStateRef.current !== 'playing') {
      pulsePlayProp(true);
    }
  }, [pulsePlayProp]);

  // Sync videoId when track changes. The play prop is reset to false
  // first: a leftover `true` made the library AUTO-PLAY the new video on
  // cue (including on the receiver, before the scheduled sync start) and
  // a leftover `false` after an autoplayed predecessor did the reverse.
  // playPrepared remains the single start trigger for every track.
  useEffect(() => {
    if (targetVideoId && targetVideoId !== activeVideoId) {
      setHasEmbedError(false);
      setPlayProp(false);
      setActiveVideoId(targetVideoId);
      activeVideoIdRef.current = targetVideoId;
      // Race guard: playPrepared for the new track can issue its play
      // command BEFORE this render commits (the command path is
      // microtasks; this effect is a commit). The reset above would
      // then land AFTER the play and silently cancel it, with nothing
      // left to re-issue it. If play is desired, re-assert shortly
      // after the commit; the 'video cued' handler re-asserts too.
      const t = setTimeout(() => reassertPlayIfIntended(), 350);
      return () => clearTimeout(t);
    }
  }, [targetVideoId, activeVideoId, setPlayProp, reassertPlayIfIntended]);

  // NOTE: there is deliberately NO effect mirroring app isPlaying into
  // playerPlayState. That mirror was a second writer of the play prop:
  // when it and the bridge disagreed with the iframe's real state, every
  // app play/pause became a no-op (the prop only acts on transitions).
  // The bridge — driven by YouTubeProvider — is the ONLY writer now, and
  // app state follows the player via state-change events.

  // Register bridge with YouTubeProvider
  useEffect(() => {
    const bridge: YouTubePlayerBridge = {
      // Edge-guaranteed commands: if the prop already holds the target
      // value but the player reports the opposite state, pulse through
      // the opposite value so the library sees a real transition.
      play: async () => {
        const reported = lastReportedStateRef.current;
        if (playPropRef.current && reported !== 'playing' && reported !== 'buffering') {
          pulsePlayProp(true);
        } else {
          setPlayProp(true);
        }
      },
      pause: async () => {
        const reported = lastReportedStateRef.current;
        if (!playPropRef.current && (reported === 'playing' || reported === 'buffering')) {
          pulsePlayProp(false);
        } else {
          setPlayProp(false);
        }
      },
      seekTo: async (seconds: number) => {
        if (playerRef.current) {
          playerRef.current.seekTo(seconds, true);
        }
      },
      getCurrentTime: async () => {
        if (playerRef.current) {
          const v = await withReadTimeout(
            playerRef.current.getCurrentTime(),
            1500,
            lastTimeRef.current
          );
          if (typeof v === 'number' && Number.isFinite(v)) {
            lastTimeRef.current = v;
          }
        }
        return lastTimeRef.current;
      },
      getDuration: async () => {
        if (playerRef.current) {
          const v = await withReadTimeout(
            playerRef.current.getDuration(),
            1500,
            lastDurationRef.current
          );
          if (typeof v === 'number' && Number.isFinite(v)) {
            lastDurationRef.current = v;
          }
        }
        return lastDurationRef.current;
      },
      cueVideo: async (vid: string, gen = 0) => {
        if (!vid) return false;

        if (activeVideoIdRef.current === vid && isIframeReadyRef.current) {
          return true;
        }

        // Already-cued fast path: if the player has ALREADY reported
        // 'video cued' for this video (host pre-mounted, or prepare
        // was delayed behind a provider switch), no second cued event
        // will ever fire for a play=false video — waiting for one
        // burned the full timeout and then declared a cued video
        // "failed". The last reported state is the truth; use it.
        if (
          activeVideoIdRef.current === vid &&
          (lastReportedStateRef.current === 'video cued' ||
            lastReportedStateRef.current === 'cued')
        ) {
          return true;
        }

        // Cue, never autoplay: reset the play prop before the videoId
        // changes so the library's load uses play=false.
        setPlayProp(false);
        setActiveVideoId(vid);
        activeVideoIdRef.current = vid;

        // Wait for the REAL cue confirmation ('video cued' in
        // onChangeState, or onReady for the video actually loaded).
        // The previous switch path returned true immediately, so
        // prepare() declared readiness before the new video existed
        // and play+verification raced the library's injection — track
        // switches were timing coin flips.
        return new Promise<boolean>((resolve) => {
          if (pendingCueRef.current) {
            clearTimeout(pendingCueRef.current.timeoutId);
            pendingCueRef.current.resolve(true);
          }

          // The timeout resolves THIS entry, identified by object
          // identity — the old generation comparison could strand the
          // promise forever if the entry was displaced without being
          // resolved, parking prepare() on it indefinitely.
          const entry: PendingCue = {
            videoId: vid,
            generation: gen,
            resolve,
            reject: () => {},
            timeoutId: setTimeout(() => {
              if (pendingCueRef.current === entry) {
                pendingCueRef.current = null;
                resolve(false);
              }
            }, ytCueBudgetMs({
              iframeReady: isIframeReadyRef.current,
              hasEverBeenReady: hasEverBeenReadyRef.current,
              readyWindowStartedAtMs: readyWindowStartedAtRef.current,
              nowMs: Date.now(),
            })),
          };
          pendingCueRef.current = entry;
        });
      },
      isReady: () => isIframeReady,
      hasEverBeenReady: () => hasEverBeenReadyRef.current,
      getVideoId: () => activeVideoId,
    };

    youtubeProvider.registerBridge(bridge);
    return () => {
      youtubeProvider.registerBridge(null);
    };
  }, [isIframeReady, activeVideoId]);

  const onReady = useCallback(() => {
    hasEverBeenReadyRef.current = true;
    setIsIframeReady(true);
    isIframeReadyRef.current = true;
    setHasEmbedError(false);
    // The video actually loaded at onReady is the one fed to the
    // player (activeVideoIdRef) — resolving a pending cue for any
    // other video would declare readiness for a video that hasn't
    // cued yet. (This used to compare against the FIRST video the host
    // ever mounted with, so any host that had mounted earlier for a
    // cross-matched song could never confirm a cue here and burned
    // the full 8s timeout.)
    if (pendingCueRef.current && pendingCueRef.current.videoId === activeVideoIdRef.current) {
      clearTimeout(pendingCueRef.current.timeoutId);
      pendingCueRef.current.resolve(true);
      pendingCueRef.current = null;
    }
    reassertPlayIfIntended();
  }, [reassertPlayIfIntended]);

  const onChangeState = useCallback((state: string) => {
    lastReportedStateRef.current = state;
    youtubeProvider.onPlayerStateChange(state as YouTubePlayerState);
    if (state === 'unstarted') {
      reassertPlayIfIntended();
    }
    if (state === 'playing' || state === 'buffering') {
      setHasEmbedError(false);
    }
    if (state === 'video cued' || state === 'cued') {
      reassertPlayIfIntended();
      // Only a genuine 'cued' state confirms a pending cue — previously
      // ANY state change (including buffering of the previous video)
      // resolved it, so readiness was declared before the video existed.
      // The state describes the video currently fed to the player, so
      // only a pending cue FOR that video may resolve here.
      if (pendingCueRef.current && pendingCueRef.current.videoId === activeVideoIdRef.current) {
        clearTimeout(pendingCueRef.current.timeoutId);
        pendingCueRef.current.resolve(true);
        pendingCueRef.current = null;
      }
    }
  }, [reassertPlayIfIntended]);

  const onError = useCallback((error?: string) => {
    const resolvedError = error || 'embed_restricted';
    console.warn('[YouTubePlayerHost] Player error:', resolvedError);
    // Pre-warm failures are silent: nothing is playing, the user
    // asked for nothing, and the first real tap simply takes the
    // cold path with its full budget + retry.
    if (isPrewarmOnlyRef.current) {
      if (pendingCueRef.current) {
        clearTimeout(pendingCueRef.current.timeoutId);
        pendingCueRef.current.resolve(false);
        pendingCueRef.current = null;
      }
      return;
    }
    setHasEmbedError(true);
    youtubeProvider.onPlayerError(resolvedError);
    if (pendingCueRef.current) {
      clearTimeout(pendingCueRef.current.timeoutId);
      pendingCueRef.current.resolve(false);
      pendingCueRef.current = null;
    }
  }, []);

  // Ready watchdog: if the iframe never reports ready, neither
  // onReady nor onError fires (the null-origin initialisation failure
  // was exactly that silent), and the overlay would spin on "Loading
  // video stream..." forever with an unresponsive play button. Bound
  // the wait and route the failure through the normal error path so
  // the user gets the toast + fallback overlay and can pick another
  // track. If the player does become ready later, onReady clears the
  // error state again.
  useEffect(() => {
    if (!targetVideoId || isIframeReady) {
      if (isIframeReady) readyWindowStartedAtRef.current = null;
      return;
    }
    if (readyWindowStartedAtRef.current == null) {
      readyWindowStartedAtRef.current = Date.now();
    }
    // Cold WebView sandbox startup on Android can take >12s on first
    // load; the ready window (youtubeTimeouts) is shared with
    // cueVideo's budget so neither gives up before the other.
    const timeoutMs = ytReadyWindowMs(hasEverBeenReadyRef.current);
    const timer = setTimeout(() => {
      if (!isIframeReadyRef.current) {
        onError('player_not_ready');
      }
    }, timeoutMs);
    return () => clearTimeout(timer);
  }, [targetVideoId, isIframeReady, onError]);

  if ((!isYouTubeActive && !isPrewarmOnly) || !activeVideoId) {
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
          // useLocalHTML is LOAD-BEARING, not a preference. Without it
          // the library loads its REMOTE player page
          // (lonelycpp.github.io/.../iframe_v2.html), whose message
          // handler switches on the raw string — case "playVideo" —
          // while the library's JS sends JSON.stringify({eventName:
          // "playVideo"}). The two never match, so EVERY play/pause/
          // seek command was silently dropped: the player reported
          // its states faithfully (cued, unstarted) but could never
          // be told to play. That was the root cause of every YouTube
          // failure across the device tests. The local page built
          // from PlayerScripts.js JSON.parses commands correctly.
          useLocalHTML={true}
          // baseUrlOverride is equally load-bearing. With
          // useLocalHTML and NO baseUrl, the WebView loads the inline
          // HTML from about:blank — a null origin with no Referer —
          // and YouTube refuses embeds from null origins: embeddable
          // videos came back 101/150 (surfaced as embed_restricted)
          // and others failed initialisation silently (no onReady, no
          // onError, an eternal "Loading video stream..."). Serving
          // the page from our own backend origin gives the embed the
          // valid https origin/Referer YouTube requires.
          baseUrlOverride="https://parallel-drive-new.vercel.app"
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
            // The message bridge is Android only: it repairs the
            // library→player command path (see MESSAGE_BRIDGE_SCRIPT);
            // iOS delivers postMessage to window correctly and needs
            // no bridge. The media-session script runs on both
            // platforms and is inert where unsupported (see
            // MEDIA_SESSION_SCRIPT).
            // Tightened from the library default ['*'] (run-2 Low):
            // only our player page origin and YouTube embed origins
            // may load in this WebView; anything else is handed to
            // the OS instead of navigating the player.
            originWhitelist: [
              'https://parallel-drive-new.vercel.app',
              'https://*.youtube.com',
              'https://*.youtube-nocookie.com',
            ],
            injectedJavaScriptBeforeContentLoaded:
              Platform.OS === 'android'
                ? MESSAGE_BRIDGE_SCRIPT + MEDIA_SESSION_SCRIPT
                : MEDIA_SESSION_SCRIPT,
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
