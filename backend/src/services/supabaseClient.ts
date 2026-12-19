import { createClient, SupabaseClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import path from 'path';
import { fetchWithTimeout, DB_CALL_TIMEOUT_MS } from '../lib/timeouts';

dotenv.config();
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

function getSupabaseConfig(): { url: string; key: string } {
  const url = process.env.SUPABASE_URL;
  const key =
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SERVICE_KEY;

  if (!url || !key) {
    if (process.env.NODE_ENV === 'test') {
      return { url: 'https://test.supabase.co', key: 'test-service-key' };
    }
    throw new Error(
      '[FATAL] Missing required Supabase credentials. Set SUPABASE_URL and SUPABASE_SECRET_KEY (or SUPABASE_SERVICE_ROLE_KEY) in the environment.'
    );
  }
  return { url, key };
}

const { url, key } = getSupabaseConfig();
// Every DB/Auth/RPC call is bounded (lib/timeouts) and the server
// client never persists or auto-refreshes a session: it acts with the
// service key and only verifies end-user tokens via auth.getUser().
export const supabase: SupabaseClient = createClient(url, key, {
  global: { fetch: fetchWithTimeout(fetch, DB_CALL_TIMEOUT_MS) as typeof fetch },
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
});
export default supabase;
