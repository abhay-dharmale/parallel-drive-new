import React, { memo } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import { Image, ImageStyle } from 'expo-image';
import { Colors, Typography, Spacing, BorderRadius } from '../utils/tokens';
import { Song } from '../context/AppContext';
import { formatDuration } from '../utils/proximity';

interface SongRowProps {
  song: Song;
  isPlaying: boolean;
  onPress: (song: Song) => void;
}

/** Fixed row height — must match getItemLayout in MusicSearchScreen */
export const SONG_ROW_HEIGHT = 68;

import { useTheme } from '../utils/theme';

function SongRow({ song, isPlaying, onPress }: SongRowProps): React.ReactElement {
  const { colors, isDark } = useTheme();

  return (
    <TouchableOpacity
      style={[
        styles.row,
        isPlaying && {
          backgroundColor: isDark
            ? colors.surfaceContainerHigh
            : colors.surfaceContainerLow,
        },
      ]}
      onPress={() => onPress(song)}
      activeOpacity={0.7}
      accessibilityRole="button"
      accessibilityLabel={`Play ${song.title} by ${song.artist}`}
    >
      {/* Thumbnail */}
      <View style={styles.imageWrapper}>
        {song.thumbnail ? (
          <Image
            source={{ uri: song.thumbnail }}
            style={styles.thumbnail as ImageStyle}
            contentFit="cover"
            cachePolicy="memory-disk"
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
            <Text style={[styles.noImageText, { color: colors.onSurfaceVariant }]}>
              ♪
            </Text>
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
          {song.title}
        </Text>
        <Text
          style={[styles.artist, { color: colors.onSurfaceVariant }]}
          numberOfLines={1}
        >
          {song.artist}
        </Text>
      </View>

      {/* Duration + playing indicator */}
      <View style={styles.right}>
        {isPlaying && (
          <View
            style={[styles.playingDot, { backgroundColor: colors.primary }]}
          />
        )}
        <Text style={[styles.duration, { color: colors.onSurfaceVariant }]}>
          {formatDuration(song.duration)}
        </Text>
      </View>
    </TouchableOpacity>
  );
}

export default memo(SongRow);

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    height: SONG_ROW_HEIGHT,
    gap: Spacing.md,
  },
  rowActive: {
    backgroundColor: Colors.surfaceContainerLow,
  },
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
    backgroundColor: Colors.surfaceContainerHigh,
    alignItems: 'center',
    justifyContent: 'center',
  },
  noImageText: { fontSize: 18, color: Colors.onSurfaceVariant },
  info: { flex: 1 },
  title: {
    ...Typography.labelLg,
    color: Colors.onSurface,
    fontFamily: 'PlusJakartaSans_600SemiBold',
  },
  titleActive: { color: Colors.primary },
  artist: { ...Typography.bodySm, color: Colors.onSurfaceVariant, marginTop: 2 },
  right: { alignItems: 'flex-end', gap: 4 },
  playingDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: Colors.primary,
  },
  duration: { ...Typography.labelMd, color: Colors.onSurfaceVariant },
});
