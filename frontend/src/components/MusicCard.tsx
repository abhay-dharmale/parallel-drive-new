import React, { useState, useCallback, useRef, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
} from 'react-native';
import { Image } from 'expo-image';
import Slider from '@react-native-community/slider';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../navigation/RootNavigator';
import { Colors, Typography, Spacing, BorderRadius, Shadows } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import {
  useAppState,
  useAppDispatch,
  useChannel,
  broadcastMusicInvite,
  broadcastMusicResume,
  broadcastMusicPlay,
  broadcastMusicPause,
  broadcastMusicSeek,
  ALWAYS_ALLOW_MUSIC_KEY,
  Song,
} from '../context/AppContext';
import * as audioService from '../services/audioPlayerService';
import { authFetch } from '../services/supabaseClient';
import { formatDuration } from '../utils/proximity';
import AppIcon from './AppIcon';

interface Props {
  navigation: NativeStackNavigationProp<RootStackParamList, 'ActiveDrive'>;
}

export default function MusicCard({ navigation }: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const appState = useAppState();
  const dispatch = useAppDispatch();
  const channel = useChannel();

  const [expanded, setExpanded] = useState(false);
  const [loadingPlay, setLoadingPlay] = useState(false);
  const [seekDragging, setSeekDragging] = useState(false);
  const [seekValue, setSeekValue] = useState(0);

  const { music, user, alwaysAllowMusic } = appState;
  const {
    currentSong,
    isPlaying,
    positionMs,
    durationMs,
    partnerSyncRequest,
    activeEventId,
    tickAuthorityUserId,
  } = music;

  // Auto-expand when partner sends sync request
  useEffect(() => {
    if (partnerSyncRequest) setExpanded(true);
  }, [partnerSyncRequest]);

  // ── Toggle play/pause ──────────────────────────────────────
  const handlePlayPause = useCallback(async () => {
    if (!currentSong) {
      navigation.navigate('MusicSearch');
      return;
    }
    try {
      if (isPlaying) {
        await audioService.pauseAudio();
        dispatch({ type: 'SET_PLAYING', payload: false });
        const pos = await audioService.getPosition();
        if (channel && user) {
          broadcastMusicPause(
            channel,
            pos,
            user.displayName || 'Driver',
            currentSong.id,
            tickAuthorityUserId ?? user.id,
            user.id,
            activeEventId || undefined
          );
        }
      } else {
        // Verify native player track matches UI currentSong before resuming
        const activeTrack = audioService.getActiveTrack();
        if (
          !activeTrack ||
          activeTrack.songId !== currentSong.id ||
          activeTrack.status === 'error'
        ) {
          console.warn(
            '[music-card] Native player track mismatch on resume. Preparing track:',
            currentSong.id,
            activeTrack?.songId
          );
          if (currentSong.audioUrl) {
            const ready = await audioService.prepareAudio(currentSong.id, currentSong.audioUrl);
            if (!ready) {
              console.warn('[music-card] Failed to re-prepare track on resume');
              navigation.navigate('MusicSearch');
              return;
            }
          } else {
            navigation.navigate('MusicSearch');
            return;
          }
        }

        const resumed = await audioService.resumeAudio();
        if (!resumed) {
          console.warn('[music-card] resumeAudio failed');
          return;
        }

        dispatch({ type: 'SET_PLAYING', payload: true });
        dispatch({ type: 'SET_TICK_AUTHORITY', payload: user?.id ?? null });
        const pos = await audioService.getPosition();
        if (channel && user) {
          const eventId = `music-res-${Date.now()}`;
          dispatch({ type: 'SET_ACTIVE_EVENT_ID', payload: eventId });
          dispatch({ type: 'SET_SYNC_STATUS', payload: 'synced' });
          broadcastMusicResume(
            channel,
            pos,
            user.displayName || 'Driver',
            currentSong.id,
            user.id,
            user.id,
            eventId
          );
        }
      }
    } catch (err) {
      console.warn('[music-card] play/pause error:', err);
    }
  }, [currentSong, isPlaying, channel, user, activeEventId, tickAuthorityUserId, dispatch, navigation]);

  // ── Seek ───────────────────────────────────────────────────
  const handleSeekComplete = useCallback(
    async (value: number) => {
      setSeekDragging(false);
      const ms = Math.round(value);
      if (!isFinite(ms) || ms < 0 || !currentSong) return;

      const activeTrack = audioService.getActiveTrack();
      if (!activeTrack || activeTrack.songId !== currentSong.id || activeTrack.status === 'error') {
        console.warn('[music-card] Cannot seek: native track does not match current song');
        return;
      }

      await audioService.seekAudio(ms);
      dispatch({ type: 'UPDATE_POSITION', payload: { positionMs: ms } });
      if (channel && user) {
        broadcastMusicSeek(
          channel,
          ms,
          currentSong.id,
          tickAuthorityUserId ?? user.id,
          user.id,
          activeEventId || undefined
        );
      }
    },
    [channel, currentSong, user, activeEventId, tickAuthorityUserId, dispatch]
  );

  // ── Accept partner sync ────────────────────────────────────
  const handleAcceptSync = useCallback(async () => {
    if (!partnerSyncRequest) return;
    setLoadingPlay(true);
    try {
      const { song, positionMs: partnerPos } = partnerSyncRequest;
      const targetPos = partnerPos + 500; // 500ms 4G compensation

      const response = await authFetch(`/api/music/play/${encodeURIComponent(song.id)}`);
      if (!response.ok) throw new Error('fetch failed');
      const data = (await response.json()) as { audioUrl: string };

      const songWithUrl: Song = { ...song, audioUrl: data.audioUrl };
      dispatch({ type: 'SET_CURRENT_SONG', payload: songWithUrl });

      await audioService.playAudio(song.id, data.audioUrl, (status) => {
        if (!status.isLoaded) return;
        dispatch({
          type: 'UPDATE_POSITION',
          payload: {
            positionMs: status.positionMillis,
            durationMs: status.durationMillis ?? 0,
          },
        });
        if (status.didJustFinish) dispatch({ type: 'SET_PLAYING', payload: false });
      });

      if (targetPos > 1000) await audioService.seekAudio(targetPos);
      dispatch({ type: 'SET_PARTNER_SYNC_REQUEST', payload: null });
    } catch {
      // silent — let user retry
    } finally {
      setLoadingPlay(false);
    }
  }, [partnerSyncRequest, dispatch]);

  // ── Toggle sync mode ───────────────────────────────────────
  const handleToggleSync = useCallback(() => {
    const nextVal = !alwaysAllowMusic;
    dispatch({ type: 'SET_ALWAYS_ALLOW_MUSIC', payload: nextVal });
    AsyncStorage.setItem(ALWAYS_ALLOW_MUSIC_KEY, nextVal ? 'true' : 'false').catch(() => {});
  }, [dispatch, alwaysAllowMusic]);

  const progressMs = seekDragging ? seekValue : positionMs;

  // ──────────────────────────────────────────────────────────
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: isDark
            ? colors.surfaceContainerLow
            : colors.surfaceContainerLowest,
          borderColor: colors.divider,
        },
      ]}
    >
      {/* ── Collapsed header ─────────────────────────────── */}
      <TouchableOpacity
        style={styles.collapsedRow}
        onPress={() => setExpanded((v) => !v)}
        activeOpacity={0.8}
        accessibilityRole="button"
        accessibilityLabel={expanded ? 'Collapse music player' : 'Expand music player'}
      >
        <View style={styles.collapsedLeft}>
          {currentSong?.thumbnail ? (
            <Image
              source={{ uri: currentSong.thumbnail }}
              style={styles.thumbnailSm}
              contentFit="cover"
              cachePolicy="memory-disk"
            />
          ) : (
            <View
              style={[
                styles.thumbnailSm,
                styles.thumbnailPlaceholder,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainer
                    : colors.surfaceContainerHigh,
                },
              ]}
            >
              <AppIcon name="music" size={18} color={colors.onSurfaceVariant} />
            </View>
          )}
          <View style={styles.collapsedText}>
            <Text
              style={[styles.collapsedTitle, { color: colors.onSurface }]}
              numberOfLines={1}
            >
              {currentSong?.title ?? 'No music playing'}
            </Text>
            {currentSong && (
              <Text
                style={[styles.collapsedArtist, { color: colors.onSurfaceVariant }]}
                numberOfLines={1}
              >
                {currentSong.artist}
              </Text>
            )}
          </View>
        </View>
        <View style={styles.collapsedRight}>
          {currentSong && (
            <TouchableOpacity
              onPress={handlePlayPause}
              style={styles.playPauseSm}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <AppIcon
                name={isPlaying ? 'pause' : 'play'}
                size={16}
                color={colors.primary}
              />
            </TouchableOpacity>
          )}
          <AppIcon
            name={expanded ? 'turn-left' : 'more'}
            size={16}
            color={colors.onSurfaceVariant}
          />
        </View>
      </TouchableOpacity>

      {/* ── Expanded player ──────────────────────────────── */}
      {expanded && (
        <View style={[styles.expandedContent, { borderTopColor: colors.divider }]}>
          {/* Partner sync request banner */}
          {partnerSyncRequest && (
            <View
              style={[
                styles.syncBanner,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainerHigh
                    : colors.surfaceContainer,
                },
              ]}
            >
              <View style={styles.syncBannerLeft}>
                <AppIcon name="waveform" size={18} color={colors.primary} style={{ marginRight: 6 }} />
                <View style={styles.syncTextBlock}>
                  <Text
                    style={[styles.syncTitle, { color: colors.onSurfaceVariant }]}
                    numberOfLines={1}
                  >
                    {partnerSyncRequest.fromName} is playing
                  </Text>
                  <Text
                    style={[styles.syncSong, { color: colors.primary }]}
                    numberOfLines={1}
                  >
                    {partnerSyncRequest.song.title}
                  </Text>
                </View>
              </View>
              <TouchableOpacity
                onPress={handleAcceptSync}
                style={[styles.syncButton, { backgroundColor: colors.primary }]}
                disabled={loadingPlay}
              >
                {loadingPlay ? (
                  <ActivityIndicator color={colors.onPrimary} size="small" />
                ) : (
                  <Text style={[styles.syncButtonText, { color: colors.onPrimary }]}>
                    Play Together
                  </Text>
                )}
              </TouchableOpacity>
            </View>
          )}

          {/* Album art + song info */}
          {currentSong && (
            <>
              <View style={styles.albumRow}>
                <Image
                  source={{ uri: currentSong.thumbnail }}
                  style={styles.albumArt}
                  contentFit="cover"
                  cachePolicy="memory-disk"
                />
                <View style={styles.songInfo}>
                  <Text
                    style={[styles.songTitle, { color: colors.onSurface }]}
                    numberOfLines={2}
                  >
                    {currentSong.title}
                  </Text>
                  <Text
                    style={[styles.songArtist, { color: colors.onSurfaceVariant }]}
                    numberOfLines={1}
                  >
                    {currentSong.artist}
                  </Text>
                </View>
              </View>

              {/* Progress slider */}
              <View style={styles.progressArea}>
                <Slider
                  style={styles.slider}
                  minimumValue={0}
                  maximumValue={durationMs > 0 ? durationMs : 1}
                  value={Math.min(progressMs, durationMs > 0 ? durationMs : 0)}
                  minimumTrackTintColor={colors.primary}
                  maximumTrackTintColor={
                    isDark ? colors.surfaceContainerHigh : colors.surfaceContainer
                  }
                  thumbTintColor={colors.primary}
                  disabled={durationMs === 0}
                  onSlidingStart={(v) => {
                    setSeekDragging(true);
                    setSeekValue(v);
                  }}
                  onValueChange={(v) => setSeekValue(v)}
                  onSlidingComplete={handleSeekComplete}
                  accessibilityLabel="Seek music position"
                />
                <View style={styles.timeRow}>
                  <Text
                    style={[styles.timeText, { color: colors.onSurfaceVariant }]}
                  >
                    {formatDuration(Math.floor(progressMs / 1000))}
                  </Text>
                  <Text
                    style={[styles.timeText, { color: colors.onSurfaceVariant }]}
                  >
                    {formatDuration(Math.floor(durationMs / 1000))}
                  </Text>
                </View>
              </View>

              {/* Play/Pause button */}
              <TouchableOpacity
                onPress={handlePlayPause}
                style={[styles.playPauseBig, { backgroundColor: colors.primary }]}
                activeOpacity={0.8}
                accessibilityRole="button"
                accessibilityLabel={isPlaying ? 'Pause' : 'Play'}
              >
                <AppIcon
                  name={isPlaying ? 'pause' : 'play'}
                  size={24}
                  color={colors.onPrimary}
                />
              </TouchableOpacity>
            </>
          )}

          {/* Controls row */}
          <View style={styles.controlsRow}>
            {/* Auto-sync toggle */}
            <TouchableOpacity onPress={handleToggleSync} style={styles.syncToggle}>
              <View
                style={[
                  styles.syncDot,
                  { backgroundColor: alwaysAllowMusic ? colors.primary : colors.outline },
                ]}
              />
              <Text style={[styles.syncLabel, { color: colors.onSurfaceVariant }]}>
                {'Always-allow: '}
                <Text
                  style={{
                    color: alwaysAllowMusic ? colors.primary : colors.outline,
                    fontWeight: '700',
                  }}
                >
                  {alwaysAllowMusic ? 'ON' : 'OFF'}
                </Text>
              </Text>
            </TouchableOpacity>

            {/* Open music search */}
            <TouchableOpacity
              onPress={() => navigation.navigate('MusicSearch')}
              style={[
                styles.findMusicButton,
                {
                  backgroundColor: isDark
                    ? colors.surfaceContainerHigh
                    : colors.surfaceContainer,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel="Search for music"
            >
              <Text style={[styles.findMusicText, { color: colors.primary }]}>
                Find Music
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: Colors.surfaceContainerLowest,
    borderRadius: BorderRadius.lg,
    overflow: 'hidden',
    ...Shadows.card,
  },
  collapsedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: Spacing.lg,
  },
  collapsedLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    gap: Spacing.md,
  },
  thumbnailSm: {
    width: 40,
    height: 40,
    borderRadius: BorderRadius.sm,
  },
  thumbnailPlaceholder: {
    backgroundColor: Colors.surfaceContainer,
    alignItems: 'center',
    justifyContent: 'center',
  },
  musicNote: { fontSize: 18, color: Colors.onSurfaceVariant },
  collapsedText: { flex: 1 },
  collapsedTitle: { ...Typography.labelLg, color: Colors.onSurface },
  collapsedArtist: { ...Typography.bodySm, color: Colors.onSurfaceVariant },
  collapsedRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  playPauseSm: { padding: Spacing.xs },
  playPauseIcon: { fontSize: 20 },
  chevron: { ...Typography.bodySm, color: Colors.onSurfaceVariant, marginLeft: Spacing.xs },
  expandedContent: {
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.lg,
    gap: Spacing.md,
    borderTopWidth: 1,
    borderTopColor: Colors.surfaceContainer,
  },
  syncBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: Colors.primaryFixed,
    borderRadius: BorderRadius.md,
    padding: Spacing.md,
    marginTop: Spacing.md,
  },
  syncBannerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    gap: Spacing.sm,
  },
  syncTextBlock: { flex: 1 },
  syncEmoji: { fontSize: 20 },
  syncTitle: { ...Typography.labelMd, color: Colors.onSurfaceVariant },
  syncSong: {
    ...Typography.labelLg,
    color: Colors.primary,
    fontFamily: 'PlusJakartaSans_600SemiBold',
  },
  syncButton: {
    backgroundColor: Colors.primaryContainer,
    borderRadius: BorderRadius.full,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
    minWidth: 100,
    alignItems: 'center',
  },
  syncButtonText: { ...Typography.labelLg, color: Colors.onPrimary },
  albumRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    marginTop: Spacing.sm,
  },
  albumArt: {
    width: 64,
    height: 64,
    borderRadius: BorderRadius.md,
  },
  songInfo: { flex: 1 },
  songTitle: { ...Typography.titleMd, color: Colors.onSurface },
  songArtist: { ...Typography.bodyMd, color: Colors.onSurfaceVariant, marginTop: 2 },
  progressArea: { gap: 4 },
  slider: { width: '100%', height: 40 },
  timeRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: -8,
  },
  timeText: { ...Typography.labelMd, color: Colors.onSurfaceVariant },
  playPauseBig: {
    alignSelf: 'center',
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: Colors.primaryContainer,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playPauseBigIcon: { fontSize: 24, color: Colors.onPrimary },
  controlsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: Spacing.sm,
  },
  syncToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.sm,
  },
  syncDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: Colors.outline,
  },
  syncDotActive: { backgroundColor: Colors.primary },
  syncLabel: { ...Typography.labelMd, color: Colors.onSurfaceVariant },
  syncOn: { color: Colors.primary },
  syncOff: { color: Colors.outline },
  findMusicButton: {
    backgroundColor: Colors.surfaceContainer,
    borderRadius: BorderRadius.full,
    paddingHorizontal: Spacing.md,
    paddingVertical: Spacing.sm,
  },
  findMusicText: { ...Typography.labelLg, color: Colors.primary },
});
