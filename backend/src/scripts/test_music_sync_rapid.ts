import 'dotenv/config';
import { createClient } from '@supabase/supabase-js';
import { searchSongs, getAudioUrl } from '../services/youtubeMusicService';

const SUPABASE_URL = process.env.SUPABASE_URL!;
const SUPABASE_KEY = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_PUBLISHABLE_KEY!;
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const CODE = process.argv[2] || 'AMRVQR';

async function main() {
  console.log(`[music-test] Looking up session with code: ${CODE}`);
  const { data: session, error } = await supabase
    .from('sessions')
    .select('*')
    .eq('code', CODE)
    .single();

  if (error || !session) {
    console.error('[music-test] Session not found:', error);
    process.exit(1);
  }

  console.log(`[music-test] Found session: ${session.id}, status: ${session.status}, creator: ${session.creator_id}`);

  // Authenticate as anonymous companion user (Sarah)
  const clientKey = process.env.SUPABASE_ANON_KEY || process.env.SUPABASE_PUBLISHABLE_KEY || SUPABASE_KEY;
  const companionClient = createClient(SUPABASE_URL, clientKey);
  const authRes = await companionClient.auth.signInAnonymously();
  if (!authRes.data.session) {
    console.error('[music-test] Anonymous sign-in failed:', authRes.error);
    process.exit(1);
  }
  const token = authRes.data.session.access_token;
  const partnerUserId = authRes.data.user!.id;
  console.log(`[music-test] Companion authenticated as: ${partnerUserId}`);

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
  console.log('[music-test] Join response:', joinRes.status, joinData);

  // Connect to realtime channel
  const channel = companionClient.channel(`session:${session.id}`, {
    config: { broadcast: { self: false } },
  });

  let musicReadyReceived = false;
  let readyEventId = '';

  channel.on('broadcast', { event: 'music_ready' }, ({ payload }) => {
    console.log('[music-test] <<< RECEIVED music_ready from receiver:', payload);
    musicReadyReceived = true;
    readyEventId = payload.eventId;
  });

  channel.on('broadcast', { event: 'music_tick' }, ({ payload }) => {
    console.log('[music-test] <<< RECEIVED music_tick:', payload?.positionMs, 'ms');
  });

  await new Promise<void>((resolve, reject) => {
    channel.subscribe((status) => {
      console.log(`[music-test] Channel status: ${status}`);
      if (status === 'SUBSCRIBED') resolve();
      if (status === 'CHANNEL_ERROR') reject(new Error('Channel error'));
    });
  });

  // Step 1: Search for real track via youtubeMusicService
  console.log('[music-test] Searching for "summer" songs...');
  const searchStartTime = Date.now();
  const searchResults = await searchSongs('summer');
  const searchDuration = Date.now() - searchStartTime;
  console.log(`[music-test] Search returned ${searchResults.length} results in ${searchDuration}ms`);

  if (searchResults.length === 0) {
    console.error('[music-test] No songs found');
    process.exit(1);
  }

  const selectedSong = searchResults[0];
  console.log(`[music-test] Selected track: "${selectedSong.title}" by ${selectedSong.artist} (id: ${selectedSong.id})`);

  // Step 2: Resolve stream URL
  console.log('[music-test] Resolving audio stream URL...');
  const resolveStartTime = Date.now();
  const audioUrl = await getAudioUrl(selectedSong.id);
  const resolveDuration = Date.now() - resolveStartTime;
  console.log(`[music-test] Audio URL resolved in ${resolveDuration}ms: ${audioUrl.substring(0, 60)}...`);

  const songWithUrl = { ...selectedSong, audioUrl };
  const eventId = `inv-test-${Date.now()}`;

  // Step 3: Send music_invite
  console.log(`[music-test] >>> Broadcasting music_invite with eventId: ${eventId}`);
  await channel.send({
    type: 'broadcast',
    event: 'music_invite',
    payload: {
      eventId,
      songId: songWithUrl.id,
      song: songWithUrl,
      audioUrl: songWithUrl.audioUrl,
      userName: 'Sarah',
      sourceUserId: partnerUserId,
      positionMs: 0,
    },
  });

  // Step 4: Wait for music_ready
  console.log('[music-test] Waiting for receiver to reply with music_ready...');
  const waitStart = Date.now();
  while (!musicReadyReceived && Date.now() - waitStart < 15000) {
    await new Promise((r) => setTimeout(r, 200));
  }

  if (!musicReadyReceived) {
    console.warn('[music-test] WARNING: Did not receive music_ready within 15s');
  } else {
    console.log(`[music-test] Handshake Phase 1 SUCCESS: music_ready received in ${Date.now() - waitStart}ms!`);

    // Step 5: Send music_start_at
    const startDelay = 200;
    const startAt = Date.now() + startDelay;
    console.log(`[music-test] >>> Broadcasting music_start_at with startDelay: ${startDelay}ms`);
    await channel.send({
      type: 'broadcast',
      event: 'music_start_at',
      payload: {
        eventId,
        songId: songWithUrl.id,
        targetPositionMs: 0,
        startAt,
        authorityUserId: partnerUserId,
      },
    });

    console.log('[music-test] Handshake Phase 2 SUCCESS: music_start_at broadcast sent.');
  }

  // Wait 4 seconds for playback to be active on emulator
  console.log('[music-test] Letting track play for 4 seconds...');
  await new Promise((r) => setTimeout(r, 4000));

  // Step 6: Test Pause
  console.log('[music-test] >>> Broadcasting music_pause...');
  await channel.send({
    type: 'broadcast',
    event: 'music_pause',
    payload: {
      positionMs: 4000,
      userName: 'Sarah',
      songId: songWithUrl.id,
      authorityUserId: partnerUserId,
      requestingUserId: partnerUserId,
      eventId,
    },
  });

  await new Promise((r) => setTimeout(r, 2000));

  // Step 7: Test Seek to 15s
  console.log('[music-test] >>> Broadcasting music_seek to 15000ms...');
  await channel.send({
    type: 'broadcast',
    event: 'music_seek',
    payload: {
      positionMs: 15000,
      songId: songWithUrl.id,
      authorityUserId: partnerUserId,
      requestingUserId: partnerUserId,
      eventId,
    },
  });

  await new Promise((r) => setTimeout(r, 1500));

  // Step 8: Test Resume
  console.log('[music-test] >>> Broadcasting music_resume...');
  await channel.send({
    type: 'broadcast',
    event: 'music_resume',
    payload: {
      positionMs: 15000,
      userName: 'Sarah',
      songId: songWithUrl.id,
      authorityUserId: partnerUserId,
      requestingUserId: partnerUserId,
      eventId,
    },
  });

  console.log('[music-test] All control actions sent! Monitoring channel for 5 seconds...');
  await new Promise((r) => setTimeout(r, 5000));

  await companionClient.removeChannel(channel);
  console.log('[music-test] Test completed successfully.');
}

main().catch((err) => {
  console.error('[music-test] Error:', err);
  process.exit(1);
});
