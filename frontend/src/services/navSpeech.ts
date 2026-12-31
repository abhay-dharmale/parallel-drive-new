/**
 * navSpeech.ts — spoken guidance. A newer prompt replaces an older one
 * instead of queueing behind it, and music is lowered while speaking.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Speech from 'expo-speech';
import { setDucked } from './audioPlayerService';

const VOICE_KEY = 'pd_nav_voice';

let current = 0;
let restoreTimer: ReturnType<typeof setTimeout> | null = null;

function release(prompt: number): void {
  if (prompt !== current) return;
  if (restoreTimer) clearTimeout(restoreTimer);
  restoreTimer = null;
  setDucked(false);
}

/** `maxMs`: the volume comes back by then even if the engine never reports. */
export function speakGuidance(text: string, maxMs = 4000 + text.length * 90): void {
  const prompt = ++current;
  void Speech.stop();
  if (restoreTimer) clearTimeout(restoreTimer);
  setDucked(true);
  restoreTimer = setTimeout(() => release(prompt), maxMs);
  const done = () => release(prompt);
  Speech.speak(text, { language: 'en', rate: 1.0, onDone: done, onStopped: done, onError: done });
}

export function stopGuidance(): void {
  void Speech.stop();
  release(current);
}

/** The driver's last choice; on unless they muted it. */
export async function loadVoiceGuidance(): Promise<boolean> {
  try {
    return (await AsyncStorage.getItem(VOICE_KEY)) !== 'off';
  } catch {
    return true;
  }
}

export function saveVoiceGuidance(enabled: boolean): void {
  AsyncStorage.setItem(VOICE_KEY, enabled ? 'on' : 'off').catch(() => {});
}
