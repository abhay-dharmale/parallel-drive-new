import { useCallback, useEffect, useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useIsFocused } from '@react-navigation/native';
import { PRIVACY_STORAGE_KEY } from '../components/PrivacyDisclosureModal';

// Set once agreed, so later screens do not read storage again.
let agreed = false;

/**
 * Whether the screen in front must show the privacy sheet. Used by
 * every screen that leads into a drive: an invite link opens Join
 * without passing Home, so a check on Home alone could be skipped.
 */
export function usePrivacyConsent(): { askConsent: boolean; acknowledge: () => void } {
  const isFocused = useIsFocused();
  const [needed, setNeeded] = useState(false);

  useEffect(() => {
    if (!isFocused) return;
    if (agreed) {
      setNeeded(false);
      return;
    }
    let live = true;
    AsyncStorage.getItem(PRIVACY_STORAGE_KEY)
      .then((value) => {
        if (value === 'true') agreed = true;
        if (live) setNeeded(!agreed);
      })
      // Unreadable storage is not consent: ask again.
      .catch(() => {
        if (live) setNeeded(!agreed);
      });
    return () => {
      live = false;
    };
  }, [isFocused]);

  const acknowledge = useCallback(() => {
    agreed = true;
    setNeeded(false);
    AsyncStorage.setItem(PRIVACY_STORAGE_KEY, 'true').catch(() => {});
  }, []);

  return { askConsent: isFocused && needed, acknowledge };
}
