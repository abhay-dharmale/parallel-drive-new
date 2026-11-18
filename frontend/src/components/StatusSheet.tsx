import React, { useState, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  Modal,
  TouchableWithoutFeedback,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import { Spacing, BorderRadius } from '../utils/tokens';
import { useTheme } from '../utils/theme';
import { useChannel, useAppState, broadcastVibe } from '../context/AppContext';
import AppIcon, { IconName } from './AppIcon';

export interface StatusItem {
  id: string;
  label: string;
  icon: IconName;
  emoji: string;
}

export const STATUS_TILES: StatusItem[] = [
  { id: 'jamming', label: 'Jamming', icon: 'jamming', emoji: '🎵' },
  { id: 'low_fuel', label: 'Low fuel', icon: 'low-fuel', emoji: '⛽' },
  { id: 'pit_stop', label: 'Pit stop', icon: 'pit-stop', emoji: '🛑' },
  { id: 'coffee', label: 'Coffee', icon: 'coffee', emoji: '☕' },
  { id: 'food_stop', label: 'Food stop', icon: 'food-stop', emoji: '🍴' },
  { id: 'need_break', label: 'Need a break', icon: 'need-break', emoji: '🌙' },
];

interface Props {
  visible: boolean;
  onClose: () => void;
  partnerName?: string;
  initialSelectedId?: string;
}

export default function StatusSheet({
  visible,
  onClose,
  partnerName = 'Partner',
  initialSelectedId,
}: Props): React.ReactElement {
  const { colors, isDark } = useTheme();
  const channel = useChannel();
  const appState = useAppState();
  const [selectedId, setSelectedId] = useState<string | null>(initialSelectedId ?? null);
  const [sentToast, setSentToast] = useState(false);

  const handleSelectStatus = useCallback(
    async (item: StatusItem) => {
      setSelectedId(item.id);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

      if (channel) {
        broadcastVibe(channel, item.emoji, appState.user?.displayName || 'Driver');
      }

      setSentToast(true);

      setTimeout(() => {
        setSelectedId(null);
        setSentToast(false);
        onClose();
      }, 650);
    },
    [channel, appState.user?.displayName, onClose]
  );

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <TouchableWithoutFeedback onPress={onClose}>
        <View style={styles.backdrop}>
          <TouchableWithoutFeedback>
            <View
              style={[
                styles.sheetContainer,
                {
                  backgroundColor: isDark ? colors.surface : colors.surface,
                  borderColor: colors.line,
                },
              ]}
            >
              {/* Drag Handle */}
              <View style={styles.handleContainer}>
                <View
                  style={[
                    styles.handle,
                    { backgroundColor: isDark ? 'rgba(255, 255, 255, 0.2)' : 'rgba(10, 18, 48, 0.2)' },
                  ]}
                />
              </View>

              {/* Title & Subtitle */}
              <View style={styles.header}>
                <Text style={[styles.title, { color: colors.onBackground }]}>
                  Tell {partnerName}
                </Text>
                <Text style={[styles.subtitle, { color: colors.onSurfaceVariant }]}>
                  {sentToast ? `Sent to ${partnerName}` : "One tap. They'll feel it as a gentle buzz."}
                </Text>
              </View>

              {/* 2-Column Grid of 6 Status Tiles */}
              <View style={styles.grid}>
                {STATUS_TILES.map((item) => {
                  const isSelected = selectedId === item.id;
                  return (
                    <TouchableOpacity
                      key={item.id}
                      onPress={() => handleSelectStatus(item)}
                      activeOpacity={0.8}
                      style={[
                        styles.tile,
                        {
                          backgroundColor: isSelected
                            ? colors.cobalt
                            : isDark
                            ? colors.surfaceContainerLow
                            : colors.surfaceContainerLow,
                          borderColor: isSelected ? colors.cobalt : colors.line,
                        },
                      ]}
                      accessibilityRole="button"
                      accessibilityLabel={`Send status ${item.label}`}
                    >
                      <View
                        style={{
                          transform: [{ scale: isSelected ? 1.15 : 1 }],
                          marginBottom: Spacing.sm,
                        }}
                      >
                        <AppIcon
                          name={item.icon}
                          size={28}
                          color={isSelected ? '#FFFFFF' : colors.cobalt}
                        />
                      </View>
                      <Text
                        style={[
                          styles.tileLabel,
                          {
                            color: isSelected
                              ? '#FFFFFF'
                              : colors.onBackground,
                          },
                        ]}
                      >
                        {item.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>
          </TouchableWithoutFeedback>
        </View>
      </TouchableWithoutFeedback>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.5)',
    justifyContent: 'flex-end',
  },
  sheetContainer: {
    borderTopLeftRadius: BorderRadius.sheet,
    borderTopRightRadius: BorderRadius.sheet,
    paddingHorizontal: 26,
    paddingTop: 12,
    paddingBottom: 36,
    borderWidth: 1,
    borderBottomWidth: 0,
  },
  handleContainer: {
    alignItems: 'center',
    paddingVertical: 8,
  },
  handle: {
    width: 44,
    height: 4,
    borderRadius: 2,
  },
  header: {
    marginTop: 4,
    marginBottom: Spacing.md,
  },
  title: {
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: -0.4,
    marginBottom: 3,
  },
  subtitle: {
    fontSize: 13,
    fontWeight: '400',
    letterSpacing: -0.1,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 10,
    justifyContent: 'space-between',
  },
  tile: {
    width: '48%',
    height: 76,
    borderRadius: 18,
    padding: 12,
    justifyContent: 'space-between',
    borderWidth: 1,
  },
  tileIcon: {
    fontSize: 22,
  },
  tileLabel: {
    fontSize: 15,
    fontWeight: '600',
    letterSpacing: -0.2,
  },
});
