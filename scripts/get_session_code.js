const { createClient } = require('../frontend/node_modules/@supabase/supabase-js');

const supabase = createClient(
  'https://igrcvzqazmxmdgabgirz.supabase.co',
  'sb_secret_WKbZ4dbQJO0DV8FcRYhreQ_eq45CK2o'
);

async function getHostDriveCode() {
  try {
    const { data, error } = await supabase
      .from('sessions')
      .select('id, code, status, creator_id')
      .order('created_at', { ascending: false })
      .limit(1);

    if (error) {
      console.error('[getHostDriveCode] error:', error.message);
      return null;
    }

    if (data && data.length > 0) {
      console.log('[getHostDriveCode] Found latest active session:', data[0]);
      return data[0];
    }
    return null;
  } catch (err) {
    console.error('[getHostDriveCode] exception:', err.message);
    return null;
  }
}

if (require.main === module) {
  getHostDriveCode().then(sess => console.log('Result:', sess));
}

module.exports = { getHostDriveCode };
