// Place search when the fast server is down (seen live, 2026-12-31).
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTsModule } = require('./helpers/harness');

console.warn = () => {};
const REL = 'frontend/src/services/geocodingService.ts';
const place = { display_name: 'Shaniwar Wada, Pune', lat: '18.519', lon: '73.855' };

test('a dead fast server costs one wait, not one per search', async () => {
  const asked = [];
  global.fetch = async (url) => {
    asked.push(String(url).includes('photon') ? 'fast' : 'backup');
    if (String(url).includes('photon')) throw new TypeError('Network request failed');
    return { ok: true, json: async () => [place] };
  };
  const g = loadTsModule(REL);
  assert.equal((await g.searchPlaces('shaniwar'))[0].lat, 18.519);
  assert.equal((await g.searchPlaces('shaniwar wada'))[0].lat, 18.519);
  assert.deepEqual(asked, ['fast', 'backup', 'backup']);
});

test('search trouble is not reported as a place that does not exist', async () => {
  let photon = 'down';
  let backup = [];
  global.fetch = async (url) => {
    if (String(url).includes('photon')) {
      if (photon === 'down') throw new TypeError('Network request failed');
      return { ok: true, json: async () => ({ features: [] }) };
    }
    if (backup === null) throw new TypeError('Network request failed');
    return { ok: true, json: async () => backup };
  };
  let g = loadTsModule(REL);
  await g.searchPlaces('pune universit');
  assert.equal(g.searchHadTrouble(), true, 'only the backup looked');
  g = loadTsModule(REL);
  photon = 'up';
  await g.searchPlaces('asdfgh');
  assert.equal(g.searchHadTrouble(), false, 'both looked: it really is not there');
  backup = null;
  await g.searchPlaces('qwerty');
  assert.equal(g.searchHadTrouble(), true);
});
