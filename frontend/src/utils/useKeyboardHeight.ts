import { useState, useEffect } from 'react';
import { Keyboard, Platform } from 'react-native';

/**
 * Tracks the active soft keyboard height across both iOS and Android
 * (including inside transparent/translucent Modals on Android 15 edge-to-edge).
 */
export function useKeyboardHeight(): { keyboardHeight: number; isKeyboardVisible: boolean } {
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';

    const showSub = Keyboard.addListener(showEvent, (e) => {
      const h = e?.endCoordinates?.height ?? 0;
      setKeyboardHeight(h > 0 ? h : 0);
    });

    const hideSub = Keyboard.addListener(hideEvent, () => {
      setKeyboardHeight(0);
    });

    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  return {
    keyboardHeight,
    isKeyboardVisible: keyboardHeight > 0,
  };
}
