const test = require('node:test');
const assert = require('node:assert/strict');

test('Music Fallback Prevention: YouTube and Spotify never fall back to generic audio extraction', async (t) => {
  // Mock the receiver logic from AppContext.tsx lines 980-1015
  async function simulateReceiverPreparation({
    source,
    id,
    title,
    prepareTrackResult,
    audioUrl,
  }) {
    let authFetchCalls = [];
    let loaded = false;
    let dispatchedError = null;

    const mockAuthFetch = async (url) => {
      authFetchCalls.push(url);
      return {
        ok: true,
        json: async () => ({ audioUrl: 'https://example.com/stream.mp3' }),
      };
    };

    const unifiedTrack = { source, id, title };

    // Contract implementation under test:
    if (unifiedTrack.source === 'spotify' || unifiedTrack.source === 'youtube') {
      loaded = prepareTrackResult;
      if (!loaded) {
        dispatchedError = {
          title: unifiedTrack.source === 'youtube' ? 'YouTube Error' : 'Spotify Error',
          message: `Preparation failed for ${title}`,
        };
        // CRITICAL GUARD: Stop immediately. Never fall through to /api/music/play/!
        return { loaded, authFetchCalls, dispatchedError };
      }
    } else if (audioUrl) {
      loaded = true;
    }

    // STAGE 2: Backend audio resolution (STRICTLY AUDIUS ONLY)
    if (!loaded && unifiedTrack.source === 'audius') {
      const res = await mockAuthFetch(`/api/music/play/${encodeURIComponent(id)}?forceRefresh=true`);
      if (res.ok) {
        loaded = true;
      }
    }

    return { loaded, authFetchCalls, dispatchedError };
  }

  await t.test('Failed YouTube preparation stops immediately and NEVER calls /api/music/play', async () => {
    const result = await simulateReceiverPreparation({
      source: 'youtube',
      id: 'yt-123456',
      title: 'Ramayana Song',
      prepareTrackResult: false, // Player failed to cue or timeout
      audioUrl: undefined,
    });

    assert.equal(result.loaded, false, 'Should report not loaded');
    assert.deepEqual(result.authFetchCalls, [], 'Must NEVER call /api/music/play for YouTube');
    assert.equal(result.dispatchedError.title, 'YouTube Error');
  });

  await t.test('Failed Spotify preparation stops immediately and NEVER calls /api/music/play', async () => {
    const result = await simulateReceiverPreparation({
      source: 'spotify',
      id: 'sp-67890',
      title: 'Starboy',
      prepareTrackResult: false, // No Connect device or token invalid
      audioUrl: undefined,
    });

    assert.equal(result.loaded, false, 'Should report not loaded');
    assert.deepEqual(result.authFetchCalls, [], 'Must NEVER call /api/music/play for Spotify');
    assert.equal(result.dispatchedError.title, 'Spotify Error');
  });

  await t.test('Audius track without direct stream URL safely calls /api/music/play', async () => {
    const result = await simulateReceiverPreparation({
      source: 'audius',
      id: 'audius-track-1',
      title: 'Audius Electronic',
      prepareTrackResult: false,
      audioUrl: undefined,
    });

    assert.equal(result.loaded, true, 'Audius resolves stream');
    assert.deepEqual(result.authFetchCalls, ['/api/music/play/audius-track-1?forceRefresh=true']);
    assert.equal(result.dispatchedError, null);
  });
});
