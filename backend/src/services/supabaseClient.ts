import { createClient, SupabaseClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
import path from 'path';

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
export const supabase: SupabaseClient = createClient(url, key);
export default supabase;
