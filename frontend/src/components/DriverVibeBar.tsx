import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ViewStyle } from 'react-native';
import { BorderRadius } from '../utils/tokens';
import { VIBE_EMOJI } from '../utils/vibes';
import AppIcon, { IconName } from './AppIcon';

/**
 * DriverVibeBar — the quick vibe bar from the Drive tab, extracted
 * (PR-6) so the Music tab renders the exact same bar. It owns NO
 * send path: taps go to the screen's existing
 * handleSendDriverVibe (which carries the shared 2s double-tap
 * cooldown across both tabs and the StatusSheet) and "More" opens
 * the screen-level StatusSheet, whose custom-message send is the
 * existing handleSendCustomMessage. Zero new broadcast calls.
 */

// Nominal rendered height: 8+8 bar padding + 4+4 button padding +
// 34 icon pill + 3 pill margin + 2 label margin + ~13 label + 2
// border = 78. Pinned as
// minHeight so the Music-tab bottom-padding maths below is exact;
// large font scaling can still grow the bar, which the list
// clearance absorbs.
export const DRIVER_VIBE_BAR_HEIGHT = 78;

// Music-tab placement: the floating dock pill is 52 high and sits
// max(insets.bottom, 12) above the screen bottom (see
// ActiveDriveScreen dockContainer/dockPill). The vibe bar pins
// directly above it with an 8 gap.
export const MUSIC_DOCK_HEIGHT = 52;
export const MUSIC_DOCK_MIN_BOTTOM_INSET = 12;
export const MUSIC_VIBE_BAR_GAP = 8;
// Breathing room between the last list row (scrolled fully up) and
// the top of the bar, so the row is never tucked under it.
export const MUSIC_LIST_BOTTOM_CLEARANCE = 24;

/** Distance from screen bottom to the bar's bottom edge on Music. */
export function musicVibeBarBottomOffset(insetBottom: number): number {
  return (
    MUSIC_DOCK_HEIGHT +
    Math.max(insetBottom, MUSIC_DOCK_MIN_BOTTOM_INSET) +
    MUSIC_VIBE_BAR_GAP
  );
}

/**
 * FlatList content paddingBottom for MusicTab when the bar is
 * pinned above the dock: dock + inset + gap + bar + clearance, so
 * the last row can always scroll clear of both. (The now-playing
 * mini-player lives in the list header, so only the last row is at
 * risk.) Constant while the tab is open — it does not shrink when
 * the keyboard hides the bar, so the list never jumps.
 */
export function musicListBottomPadding(insetBottom: number): number {
  return (
    musicVibeBarBottomOffset(insetBottom) +
    DRIVER_VIBE_BAR_HEIGHT +
    MUSIC_LIST_BOTTOM_CLEARANCE
  );
}

/**
 * Same hiding rules as the floating dock, plus Music-only: hidden
 * while the keyboard is open (search / sheet text entry) and while
 * navigating full-screen (nav not minimised). Minimised navigation
 * shows dock + bar together, exactly as on Drive.
 */
export function shouldShowMusicVibeBar(args: {
  activeTab: string;
  isKeyboardVisible: boolean;
  isNavigating: boolean;
  navMinimized: boolean;
}): boolean {
  return (
    args.activeTab === 'music' &&
    !args.isKeyboardVisible &&
    (!args.isNavigating || args.navMinimized)
  );
}

interface QuickVibe {
  emoji: string;
  sendLabel: string;
  label: string;
  icon: IconName;
  accessibilityLabel: string;
  darkBg: string;
  lightBg: string;
  /** Fixed icon colour, or 'cobalt'/'coffee' for theme-dependent. */
  iconColor: string;
}

const QUICK_VIBES: QuickVibe[] = [
  {
    emoji: VIBE_EMOJI.jamming,
    sendLabel: 'Jamming',
    label: 'Jam',
    icon: 'jamming',
    accessibilityLabel: 'Send jamming vibe',
    darkBg: 'rgba(99, 102, 241, 0.18)',
    lightBg: 'rgba(27, 70, 245, 0.1)',
    iconColor: 'cobalt',
  },
  {
    emoji: VIBE_EMOJI.lowFuel,
    sendLabel: 'Low fuel',
    label: 'Fuel',
    icon: 'low-fuel',
    accessibilityLabel: 'Send fuel vibe',
    darkBg: 'rgba(245, 158, 11, 0.16)',
    lightBg: 'rgba(245, 158, 11, 0.12)',
    iconColor: '#F59E0B',
  },
  {
    emoji: VIBE_EMOJI.pitStop,
    sendLabel: 'Pit stop',
    label: 'Stop',
    icon: 'pit-stop',
    accessibilityLabel: 'Send pit stop vibe',
    darkBg: 'rgba(239, 68, 68, 0.16)',
    lightBg: 'rgba(239, 68, 68, 0.1)',
    iconColor: '#EF4444',
  },
  {
    emoji: VIBE_EMOJI.coffee,
    sendLabel: 'Coffee',
    label: 'Coffee',
    icon: 'coffee',
    accessibilityLabel: 'Send coffee vibe',
    darkBg: 'rgba(16, 185, 129, 0.16)',
    lightBg: 'rgba(15, 77, 56, 0.1)',
    iconColor: 'coffee',
  },
];

export interface DriverVibeBarProps {
  isDark: boolean;
  lineColor: string;
  cobaltColor: string;
  textColor: string;
  /** The screen's handleSendDriverVibe — shared, cooldown-guarded. */
  onSendVibe: (emoji: string, label: string) => void | Promise<boolean>;
  /** Group drive: say on the bar that a tap reaches every car.
   *  One driver only is picked in the StatusSheet ("More"). */
  sendsToEveryone?: boolean;
  /** The vibe could not be sent at all (no drive connection). */
  onSendFailed?: () => void;
  /** Opens the screen-level StatusSheet (all vibes + custom note). */
  onMore: () => void;
  style?: ViewStyle;
  testID?: string;
}

function DriverVibeBarInner({
  isDark,
  lineColor,
  cobaltColor,
  textColor,
  onSendVibe,
  sendsToEveryone = false,
  onSendFailed,
  onMore,
  style,
  testID,
}: DriverVibeBarProps): React.ReactElement {
  const send = async (vibe: QuickVibe): Promise<void> => {
    let sent: void | boolean = false;
    try {
      sent = await onSendVibe(vibe.emoji, vibe.sendLabel);
    } catch {
      // reported below
    }
    if (sent === false) onSendFailed?.();
  };
  return (
    <View
      testID={testID}
      style={[
        styles.bar,
        {
          backgroundColor: isDark
            ? 'rgba(15, 22, 49, 0.95)'
            : 'rgba(255, 255, 255, 0.95)',
          borderColor: lineColor,
        },
        style,
      ]}
    >
      {sendsToEveryone && (
        // On the top edge, so the pinned bar height stays exact. The
        // buttons already say it to TalkBack.
        <View
          pointerEvents="none"
          importantForAccessibility="no-hide-descendants"
          style={styles.audienceWrap}
        >
          <Text
            style={[
              styles.audience,
              {
                color: textColor,
                backgroundColor: isDark ? '#0F1631' : '#FFFFFF',
                borderColor: lineColor,
              },
            ]}
          >
            To everyone
          </Text>
        </View>
      )}
      {QUICK_VIBES.map((vibe) => (
        <TouchableOpacity
          key={vibe.sendLabel}
          onPress={() => void send(vibe)}
          style={styles.btn}
          accessibilityRole="button"
          accessibilityLabel={
            sendsToEveryone ? `${vibe.accessibilityLabel} to everyone` : vibe.accessibilityLabel
          }
        >
          <View
            style={[
              styles.iconPill,
              { backgroundColor: isDark ? vibe.darkBg : vibe.lightBg },
            ]}
          >
            <AppIcon
              name={vibe.icon}
              size={18}
              color={
                vibe.iconColor === 'cobalt'
                  ? cobaltColor
                  : vibe.iconColor === 'coffee'
                    ? isDark
                      ? '#5CE0A8'
                      : '#0F4D38'
                    : vibe.iconColor
              }
            />
          </View>
          <Text style={[styles.label, { color: textColor }]}>{vibe.label}</Text>
        </TouchableOpacity>
      ))}

      <TouchableOpacity
        onPress={onMore}
        style={styles.btn}
        accessibilityRole="button"
        accessibilityLabel="More vibes"
        hitSlop={{ top: 14, bottom: 14, left: 14, right: 14 }}
      >
        <View
          style={[
            styles.iconPill,
            {
              backgroundColor: isDark
                ? 'rgba(255, 255, 255, 0.08)'
                : 'rgba(10, 18, 48, 0.06)',
            },
          ]}
        >
          <AppIcon name="more" size={18} color={cobaltColor} />
        </View>
        <Text style={[styles.label, { color: cobaltColor }]}>More</Text>
      </TouchableOpacity>
    </View>
  );
}

// Memoised: the Music copy sits over a list that re-renders on
// playback ticks in its own subtree; the bar only needs theme +
// stable handlers, so it never re-renders with the list.
const DriverVibeBar = React.memo(DriverVibeBarInner);
export default DriverVibeBar;

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-around',
    marginHorizontal: 20,
    minHeight: DRIVER_VIBE_BAR_HEIGHT,
    paddingVertical: 8,
    paddingHorizontal: 6,
    borderRadius: BorderRadius.full,
    borderWidth: 1,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 10,
    elevation: 3,
  },
  audienceWrap: {
    position: 'absolute',
    top: -10,
    left: 0,
    right: 0,
    alignItems: 'center',
  },
  audience: {
    fontSize: 10,
    fontWeight: '700',
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 9,
    borderWidth: 1,
    overflow: 'hidden',
  },
  btn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  iconPill: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 3,
  },
  label: {
    fontSize: 11,
    fontWeight: '700',
    marginTop: 2,
  },
});
