import { createClient } from '@supabase/supabase-js';
import AsyncStorage from '@react-native-async-storage/async-storage';

const supabaseUrl: string = process.env.EXPO_PUBLIC_SUPABASE_URL ?? '';
const supabaseAnonKey: string =
  process.env.EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY ??
  process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? '';

if (!supabaseUrl || !supabaseAnonKey) {
  console.warn(
    '[supabase] Missing env vars. Set EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY in .env'
  );
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    storage: AsyncStorage,
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false, // Required for React Native — no URL scheme
  },
});

function resolveApiUrl(raw?: string): string {
  const trimmed = raw?.trim().replace(/\/+$/, '');
  if (trimmed && trimmed.length > 0) {
    if (
      !__DEV__ &&
      (trimmed.includes('localhost') ||
        trimmed.includes('127.0.0.1') ||
        trimmed.includes('10.0.2.2'))
    ) {
      console.warn(
        '[API_URL] Insecure local address in release build. Forcing production HTTPS target.'
      );
      return 'https://parallel-drive-new.vercel.app';
    }
    return trimmed;
  }
  return __DEV__
    ? 'http://localhost:3000'
    : 'https://parallel-drive-new.vercel.app';
}

export const API_URL: string = resolveApiUrl(process.env.EXPO_PUBLIC_API_URL);

/**
 * Get the current Supabase access token for backend API auth.
 * Returns null if not authenticated.
 */
export async function getAccessToken(): Promise<string | null> {
  const {
    data: { session },
  } = await supabase.auth.getSession();
  return session?.access_token ?? null;
}

/**
 * Authenticated fetch wrapper — automatically attaches the Supabase JWT.
 * Use for all calls to the Parallel Drive backend.
 */
export async function authFetch(
  path: string,
  options: RequestInit = {}
): Promise<Response> {
  const token = await getAccessToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);

  try {
    return await fetch(`${API_URL}${path}`, {
      ...options,
      headers,
      signal: options.signal ?? controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}
