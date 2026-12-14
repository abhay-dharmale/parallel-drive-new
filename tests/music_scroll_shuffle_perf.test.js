const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.join(__dirname, '..');
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));

function loadModule(rel, stubs = {}) {
  const src = readSrc(rel);
  const out = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const m = { exports: {} };
  const localRequire = (id) => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    throw new Error(`unstubbed import ${id} in ${rel}`);
  };
  new Function('module', 'exports', 'require', out)(m, m.exports, localRequire);
  return m.exports;
}

const UX = loadModule('frontend/src/services/music/musicListUx.ts');
const musicTab = readSrc('frontend/src/components/MusicTab.tsx');

// Deterministic RNG for shuffle tests.
function seededRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}
const pool = (n, source = 'audius') =>
  Array.from({ length: n }, (_, i) => ({ id: `s${i}`, source }));

// ── Whole-card scroll targeting ──────────────────────────────────

test('scroll: already fully visible card is left alone', () => {
  assert.equal(
    UX.nowPlayingScrollOffset({
      cardY: 4, cardHeight: 420, viewportHeight: 700,
      contentHeight: 2000, currentOffset: 0,
    }),
    null
  );
});

test('scroll: deep-scrolled user is brought to the whole card', () => {
  const target = UX.nowPlayingScrollOffset({
    cardY: 4, cardHeight: 420, viewportHeight: 700,
    contentHeight: 2000, currentOffset: 1500,
  });
  assert.equal(target, 0); // cardY 4 - topMargin 8, clamped to 0
});

test('scroll: card below viewport scrolls minimum to reveal bottom + margin', () => {
  const target = UX.nowPlayingScrollOffset({
    cardY: 900, cardHeight: 300, viewportHeight: 700,
    contentHeight: 2400, currentOffset: 0,
  });
  assert.equal(target, 900 + 300 + 12 - 700);
  // Whole card inside viewport at target:
  assert.ok(900 >= target && 1200 + 12 <= target + 700);
});

test('scroll: card taller than viewport top-aligns', () => {
  const target = UX.nowPlayingScrollOffset({
    cardY: 100, cardHeight: 900, viewportHeight: 700,
    contentHeight: 3000, currentOffset: 1600,
  });
  assert.equal(target, 92);
});

test('scroll: target clamped to scrollable range; junk input is null', () => {
  const target = UX.nowPlayingScrollOffset({
    cardY: 1800, cardHeight: 300, viewportHeight: 700,
    contentHeight: 2000, currentOffset: 0,
  });
  assert.equal(target, 1300);
  assert.equal(
    UX.nowPlayingScrollOffset({
      cardY: NaN, cardHeight: 300, viewportHeight: 700,
      contentHeight: 2000, currentOffset: 0,
    }),
    null
  );
  assert.equal(
    UX.nowPlayingScrollOffset({
      cardY: 0, cardHeight: 0, viewportHeight: 700,
      contentHeight: 2000, currentOffset: 0,
    }),
    null
  );
});

test('scroll: partially cut card bottom still scrolls (the reported defect)', () => {
  // Card top visible, bottom 60px below the fold.
  assert.equal(
    UX.nowPlayingScrollOffset({
      cardY: 4, cardHeight: 420, viewportHeight: 700,
      contentHeight: 2000, currentOffset: 0,
    }),
    null
  ); // sanity: fully visible at offset 0
  const cut = UX.nowPlayingScrollOffset({
    cardY: 400, cardHeight: 420, viewportHeight: 700,
    contentHeight: 2000, currentOffset: 0,
  });
  assert.ok(cut !== null && 400 >= cut && 820 + 12 <= cut + 700);
});

// ── Shuffle pool logic ───────────────────────────────────────────

test('shuffle: no repeats across pages until pool exhausted', () => {
  const rng = seededRng(42);
  const items = pool(40);
  let seen = UX.initialPage(items, 10).seenIds;
  const shown = new Set(seen);
  for (let page = 0; page < 3; page++) {
    const next = UX.nextShufflePage(items, seen, 10, { rng });
    assert.equal(next.page.length, 10);
    assert.equal(next.cycleReset, false);
    for (const item of next.page) {
      assert.ok(!shown.has(UX.songPoolKey(item)), `repeat ${item.id}`);
      shown.add(UX.songPoolKey(item));
    }
    seen = next.seenIds;
  }
  assert.equal(shown.size, 40);
});

test('shuffle: exhausted pool starts a fresh full-size cycle', () => {
  const rng = seededRng(7);
  const items = pool(25);
  let seen = UX.initialPage(items, 10).seenIds;
  seen = UX.nextShufflePage(items, seen, 10, { rng }).seenIds;
  const third = UX.nextShufflePage(items, seen, 10, { rng });
  // 5 unseen remain: page completes from seen set, cycle resets.
  assert.equal(third.page.length, 10);
  assert.equal(third.cycleReset, true);
  assert.equal(new Set(third.page.map(UX.songPoolKey)).size, 10);
  assert.equal(third.remainingUnseen, 15);
});

test('shuffle: playing track stays in the page (row state preserved)', () => {
  const rng = seededRng(99);
  const items = pool(40);
  const seen = UX.initialPage(items, 10).seenIds;
  const next = UX.nextShufflePage(items, seen, 10, {
    rng,
    pinKey: 'audius_s3',
  });
  assert.ok(next.page.some((item) => item.id === 's3'));
  assert.equal(next.page.length, 10);
  assert.equal(new Set(next.page.map(UX.songPoolKey)).size, 10);
});

test('shuffle: small/empty pools and dedupe', () => {
  assert.deepEqual(UX.nextShufflePage([], [], 10).page, []);
  const small = UX.nextShufflePage(pool(4), [], 10, { rng: seededRng(1) });
  assert.equal(small.page.length, 4);
  const dupes = [
    { id: 'a', source: 'youtube' },
    { id: 'a', source: 'youtube' },
    { id: 'a', source: 'audius' },
  ];
  assert.equal(UX.dedupePool(dupes).length, 2);
  assert.equal(UX.initialPage(dupes, 10).page.length, 2);
});

test('shuffle is local: MusicTab shuffle handler performs no fetch', () => {
  const start = musicTab.indexOf('const handleShuffleSection');
  const handler = musicTab.slice(start, musicTab.indexOf('};', start));
  assert.ok(!/fetch|musicBackendGet|authFetch/.test(handler));
});

// ── Perf / wiring contracts ──────────────────────────────────────

test('perf: stable list callbacks, ref-only scroll handling', () => {
  assert.ok(musicTab.includes('const renderSongRow = useCallback'));
  assert.ok(musicTab.includes('renderItem={renderSongRow}'));
  assert.ok(musicTab.includes('keyExtractor={keyExtractor}'));
  assert.ok(musicTab.includes('getItemLayout={getItemLayout}'));
  assert.ok(!musicTab.includes('renderItem={({ item })'));
  // Scroll handler stores to a ref; it must not setState per frame.
  const onScroll = musicTab.slice(
    musicTab.indexOf('onScroll={(event)'),
    musicTab.indexOf('onScrollBeginDrag')
  );
  assert.ok(onScroll.includes('listViewportRef.current.offset'));
  assert.ok(!/set[A-Z]/.test(onScroll));
});

test('perf: bigger pools at same call cost (quota-safe)', () => {
  const yt = readSrc('backend/src/services/youtubeSearchService.ts');
  // YouTube charges per call, not per result: 40 results, same units.
  assert.ok(yt.includes("url.searchParams.set('maxResults', '40')"));
  assert.ok(yt.includes('maxResults = 40'));
  const audius = readSrc('backend/src/services/youtubeMusicService.ts');
  assert.ok(audius.includes("limit: '40'"));
  assert.ok(musicTab.includes('const POOL_MAX = 50'));
  assert.ok(musicTab.includes('const VISIBLE_PAGE_SIZE = 10'));
  // Visible page only is mounted; thumbnails prefetched for paint.
  assert.ok(musicTab.includes('data={visibleResults}'));
  assert.ok(musicTab.includes('Image.prefetch'));
});

test('scroll wiring: tap scrolls, drag cancels, card measured', () => {
  assert.ok(musicTab.includes('scrollCardIntoView(song.id)'));
  assert.ok(musicTab.includes('onLayout={onPlayerCardLayout}'));
  assert.ok(musicTab.includes('onScrollBeginDrag'));
  assert.ok(musicTab.includes('pendingCardScrollRef.current = null'));
  assert.ok(musicTab.includes('nowPlayingScrollOffset({'));
});
