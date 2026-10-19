import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.SUPABASE_URL!;
const SUPABASE_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_PUBLISHABLE_KEY!;
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const CODE = process.argv[2] || 'ZZ9VQG';

async function main() {
  console.log(`[test] Looking up session with code: ${CODE}`);
  const { data: session, error } = await supabase
    .from('sessions')
    .select('*')
    .eq('code', CODE)
    .single();

  if (error || !session) {
    console.error('[test] Session not found:', error);
    process.exit(1);
  }

  console.log(`[test] Found session: ${session.id}, status: ${session.status}, creator: ${session.creator_id}`);

  // Join session via backend API
  const joinRes = await fetch('http://localhost:3000/api/sessions/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: CODE, displayName: 'Sarah' }),
  });
  const joinData = (await joinRes.json()) as { userId?: string };
  console.log('[test] Join response:', joinRes.status, joinData);

  const partnerUserId = joinData.userId || 'test-partner-user-id';

  // Connect to realtime channel
  const channel = supabase.channel(`session:${session.id}`, {
    config: { broadcast: { self: true } },
  });

  await new Promise<void>((resolve, reject) => {
    channel.subscribe((status) => {
      console.log(`[test] Channel status: ${status}`);
      if (status === 'SUBSCRIBED') resolve();
      if (status === 'CHANNEL_ERROR') reject(new Error('Channel error'));
    });
  });

  // 1. Send Location Update
  console.log('[test] Sending location update...');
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

  // Wait 1s
  await new Promise((r) => setTimeout(r, 1000));

  // 2. Send Vibe
  console.log('[test] Sending vibe 🔥...');
  await channel.send({
    type: 'broadcast',
    event: 'vibe_sent',
    payload: {
      vibeEmoji: '🔥',
      userName: 'Sarah',
      timestamp: Date.now(),
    },
  });

  // Wait 1s
  await new Promise((r) => setTimeout(r, 1000));

  // 3. Send Destination
  console.log('[test] Sending destination_set...');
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

  console.log('[test] Companion events sent successfully! Waiting 3s before exit...');
  await new Promise((r) => setTimeout(r, 3000));
  await supabase.removeChannel(channel);
  console.log('[test] Done.');
}

main().catch((err) => {
  console.error('[test] Unhandled error:', err);
  process.exit(1);
});
