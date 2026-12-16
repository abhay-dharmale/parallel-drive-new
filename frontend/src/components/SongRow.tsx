import React, { memo } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import { Image, ImageStyle } from 'expo-image';
import { Typography, Spacing, BorderRadius } from '../utils/tokens';
import { Song } from '../context/AppContext';
import { formatDuration } from '../utils/proximity';
import AppIcon from './AppIcon';
import { useRenderCounter } from '../utils/renderCounter';

interface SongRowProps {
  song: Song;
  isPlaying: boolean;
  isLoading?: boolean;
  onPress: (song: Song) => void;
}

/** Fixed row height — must match getItemLayout in MusicSearchScreen */
export const SONG_ROW_HEIGHT = 68;

import { useTheme } from '../utils/theme';

function cleanHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'");
}

function SongRow({ song, isPlaying, isLoading, onPress }: SongRowProps): React.ReactElement {
  useRenderCounter('SongRow');
  const { colors, isDark } = useTheme();

  return (
    <TouchableOpacity
      style={[
        styles.row,
        {
          backgroundColor: isPlaying
            ? isDark
              ? 'rgba(77, 116, 255, 0.18)'
              : 'rgba(27, 70, 245, 0.1)'
            : isDark
            ? 'rgba(15, 23, 42, 0.6)'
            : 'rgba(255, 255, 255, 0.85)',
          borderColor: isPlaying ? colors.cobalt : colors.line,
        },
      ]}
      onPress={() => {
        // A re-tap of the row that is already loading used to bump
        // the selection generation and orphan the in-flight load
        // (spinner + syncing state that never settled). Ignore it.
        if (!isLoading) onPress(song);
      }}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={`Play ${song.title} by ${song.artist}`}
    >
      {/* Thumbnail */}
      <View style={[styles.imageWrapper, { backgroundColor: isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.05)' }]}>
        {song.thumbnail ? (
          <Image
            source={{ uri: song.thumbnail }}
            style={styles.thumbnail as ImageStyle}
            contentFit="cover"
            cachePolicy="memory-disk"
            priority="low"
            recyclingKey={song.id}
            transition={0}
          />
        ) : (
          <View
            style={[
              styles.noImageBox,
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
      </View>

      {/* Text info */}
      <View style={styles.info}>
        <Text
          style={[
            styles.title,
            { color: isPlaying ? colors.primary : colors.onSurface },
          ]}
          numberOfLines={1}
        >
          {cleanHtmlEntities(song.title)}
        </Text>
        <Text
          style={[styles.artist, { color: colors.onSurfaceVariant }]}
          numberOfLines={1}
        >
          {cleanHtmlEntities(song.artist || '')}
        </Text>
      </View>

      {/* Duration + playing indicator */}
      <View style={styles.right}>
        {isLoading ? (
          <ActivityIndicator size="small" color={colors.primary} />
        ) : isPlaying ? (
          <View
            style={[styles.playingDot, { backgroundColor: colors.primary }]}
          />
        ) : null}
        {song.duration > 0 && (
          <Text style={[styles.duration, { color: colors.onSurfaceVariant }]}>
            {formatDuration(song.duration)}
          </Text>
        )}
      </View>
    </TouchableOpacity>
  );
}

export default memo(SongRow);

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 10,
    height: SONG_ROW_HEIGHT,
    gap: Spacing.md,
    borderRadius: 14,
    marginBottom: 8,
    borderWidth: 1,
  },
  rowActive: {},
  imageWrapper: {
    width: 44,
    height: 44,
    borderRadius: BorderRadius.sm,
    overflow: 'hidden',
  },
  // Image style is cast to ImageStyle at usage — do not spread here
  thumbnail: {
    width: 44,
    height: 44,
  },
  noImageBox: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  noImageText: { fontSize: 18 },
  info: { flex: 1 },
  title: {
    ...Typography.labelLg,
    fontFamily: 'PlusJakartaSans_600SemiBold',
  },
  titleActive: {},
  artist: { ...Typography.bodySm, marginTop: 2 },
  right: { alignItems: 'flex-end', gap: 4 },
  playingDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  duration: { ...Typography.labelMd },
});
