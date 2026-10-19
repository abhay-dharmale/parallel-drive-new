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

  // Authenticate as anonymous companion user (Sarah)
  const clientKey = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || SUPABASE_KEY;
  const companionClient = createClient(SUPABASE_URL, clientKey);
  const authRes = await companionClient.auth.signInAnonymously();
  if (!authRes.data.session) {
    console.error('[test] Anonymous sign-in failed:', authRes.error);
    process.exit(1);
  }
  const token = authRes.data.session.access_token;
  const partnerUserId = authRes.data.user!.id;
  console.log(`[test] Companion authenticated as: ${partnerUserId}`);

  // Join session via backend API
  const joinRes = await fetch('http://localhost:3000/api/sessions/join', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ code: CODE, displayName: 'Sarah' }),
  });
  const joinData = (await joinRes.json()) as { userId?: string; sessionId?: string; error?: string };
  console.log('[test] Join response:', joinRes.status, joinData);

  if (!joinRes.ok) {
    console.error('[test] Failed to join session:', joinData);
    process.exit(1);
  }

  // Connect to realtime channel
  const channel = companionClient.channel(`session:${session.id}`, {
    config: { broadcast: { self: true } },
  });

  await new Promise<void>((resolve, reject) => {
    channel.subscribe((status) => {
      console.log(`[test] Channel status: ${status}`);
      if (status === 'SUBSCRIBED') resolve();
      if (status === 'CHANNEL_ERROR') reject(new Error('Channel error'));
    });
  });

  // 1. Send Location Update (Sarah moving in Pune ~600m away)
  console.log('[test] Sending location update...');
  await channel.send({
    type: 'broadcast',
    event: 'location_update',
    payload: {
      userId: partnerUserId,
      latitude: 18.5250,
      longitude: 73.8590,
      timestamp: Date.now(),
    },
  });

  // Wait 1.5s
  await new Promise((r) => setTimeout(r, 1500));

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

  // Wait 1.5s
  await new Promise((r) => setTimeout(r, 1500));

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

  // Wait 1.5s
  await new Promise((r) => setTimeout(r, 1500));

  // 4. Send Music Invite
  console.log('[test] Sending music_invite...');
  const inviteEventId = `invite-${Date.now()}`;
  await channel.send({
    type: 'broadcast',
    event: 'music_invite',
    payload: {
      eventId: inviteEventId,
      song: {
        id: 'mock-track-1',
        title: 'Midnight City',
        artist: 'M83',
        durationMs: 243000,
        albumArt: 'https://images.unsplash.com/photo-1514525253161-7a46d19cd819',
      },
      userName: 'Sarah',
      sourceUserId: partnerUserId,
    },
  });

  console.log('[test] All companion events sent! Keeping channel alive for 25s for verification...');
  await new Promise((r) => setTimeout(r, 25000));
  await companionClient.removeChannel(channel);
  console.log('[test] Companion script finished successfully.');
}

main().catch((err) => {
  console.error('[test] Unhandled error:', err);
  process.exit(1);
});
