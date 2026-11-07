require('dotenv').config();
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_PUBLISHABLE_KEY;
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const CODE = process.argv[2] || 'LATEST';

async function main() {
  let session;
  if (CODE === 'LATEST') {
    console.log('[test] Looking up latest active session...');
    const { data, error } = await supabase
      .from('sessions')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(1)
      .single();
    if (error || !data) {
      console.error('[test] No active session found:', error);
      process.exit(1);
    }
    session = data;
    console.log(`[test] Using latest session with code: ${session.code} (ID: ${session.id})`);
  } else {
    console.log(`[test] Looking up session with code: ${CODE}`);
    const { data, error } = await supabase
      .from('sessions')
      .select('*')
      .eq('code', CODE)
      .single();
    if (error || !data) {
      console.error('[test] Session not found:', error);
      process.exit(1);
    }
    session = data;
  }

  // 1. Sign in anonymously to get a valid user & token
  console.log('[test] Signing in anonymously...');
  const { data: authData, error: authErr } = await supabase.auth.signInAnonymously();
  if (authErr || !authData?.session) {
    console.error('[test] Auth error:', authErr);
    process.exit(1);
  }
  const token = authData.session.access_token;
  const partnerUserId = authData.user.id;
  console.log('[test] Authenticated as partner:', partnerUserId);

  // 2. Join session via backend API with Bearer token
  const joinRes = await fetch('http://localhost:3000/api/sessions/join', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ code: session.code, displayName: 'Sarah' }),
  });
  const joinData = await joinRes.json();
  console.log('[test] Join response status:', joinRes.status, 'body:', JSON.stringify(joinData));

  // Connect to realtime channel
  const channel = supabase.channel(`session:${session.id}`, {
    config: { broadcast: { self: true } },
  });

  await new Promise((resolve, reject) => {
    channel.subscribe((status) => {
      console.log(`[test] Realtime Channel status: ${status}`);
      if (status === 'SUBSCRIBED') resolve();
      if (status === 'CHANNEL_ERROR') reject(new Error('Channel error'));
    });
  });

  // 1. Send Location Update
  console.log('[test] Broadcasting location_update...');
  await channel.send({
    type: 'broadcast',
    event: 'location_update',
    payload: {
      userId: partnerUserId,
      latitude: 18.5204,
      longitude: 73.8567,
      timestamp: Date.now(),
    },
  });

  await new Promise((r) => setTimeout(r, 800));

  // 2. Send Vibe
  console.log('[test] Broadcasting vibe_sent 🔥...');
  await channel.send({
    type: 'broadcast',
    event: 'vibe_sent',
    payload: {
      vibeEmoji: '🔥',
      userName: 'Sarah',
      timestamp: Date.now(),
    },
  });

  await new Promise((r) => setTimeout(r, 800));

  // 3. Send Destination
  console.log('[test] Broadcasting destination_set (Blue Tokai Coffee)...');
  await channel.send({
    type: 'broadcast',
    event: 'destination_set',
    payload: {
      eventId: `dest-${Date.now()}`,
      destination: {
        name: 'Blue Tokai Coffee',
        lat: 18.5362,
        lng: 73.8940,
      },
      userName: 'Sarah',
      sourceUserId: partnerUserId,
      version: 1,
    },
  });

  console.log('[test] All companion events successfully broadcast! Waiting 2s...');
  await new Promise((r) => setTimeout(r, 2000));
  await supabase.removeChannel(channel);
  console.log('[test] Finished successfully.');
}

main().catch((err) => {
  console.error('[test] Fatal error:', err);
  process.exit(1);
});
