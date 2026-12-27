// Hardening pass, Phase 1: other drivers' fixes by time (S7, T-052).
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTsModule, readSrc } = require('./helpers/harness');

const { admitFix } = loadTsModule('frontend/src/utils/fixGate.ts');
const T = 1_800_000_000_000;
const gate = () => {
  const g = new Map();
  return (at, now, live = true, who = 'p') => admitFix(g, who, at, now, live);
};

test('T-052: normal fixes keep their own time; late and duplicate ones are dropped', () => {
  const admit = gate();
  assert.equal(admit(T, T + 200), T);
  assert.equal(admit(T + 2000, T + 2200), T + 2000);
  assert.equal(admit(T + 1000, T + 2300), null, 'out of order');
  assert.equal(admit(T + 2000, T + 2400), null, 'duplicate');
  assert.equal(admit(T + 3000, T + 3200), T + 3000);
});

test('T-052 S7: a future fix counts as now and does not block what follows', () => {
  const admit = gate();
  assert.equal(admit(T + 600_000, T), T, 'never ahead of now');
  assert.equal(admit(T + 602_000, T + 2000), T + 2000, 'fast clock still tracks');
  assert.equal(admit(T + 4000, T + 4100), T + 4000, 'corrected clock accepted at once');
});

test('T-052 S7: re-reading one future-dated stored row never keeps a silent driver live', () => {
  const admit = gate();
  const first = admit(T + 600_000, T, false);
  for (let s = 20; s <= 300; s += 20) {
    assert.equal(admit(T + 600_000, T + s * 1000, false), first, `after ${s}s`);
  }
});

test('T-052: an older stored row never rewinds a live position', () => {
  const admit = gate();
  admit(T, T);
  assert.equal(admit(T - 30_000, T + 1000, false), null);
  assert.equal(admit(T - 20_000, T + 2000, false), null);
  assert.equal(admit(T - 10_000, T + 3000, false), null);
  assert.equal(admit(T - 5_000, T + 4000, false), null, 'rows never re-anchor');
});

test('T-052: a sender clock set back an hour recovers after three live fixes', () => {
  const admit = gate();
  const H = 3600_000;
  admit(T, T);
  assert.equal(admit(T - H + 1000, T + 1000), null);
  assert.equal(admit(T - H + 2000, T + 2000), null);
  assert.equal(admit(T - H + 3000, T + 3000), T + 3000);
  assert.equal(admit(T - H + 4000, T + 4000), T + 4000, 'follows smoothly afterwards');
  assert.equal(admit(T - H + 4000, T + 9000, false), T + 4000, 'stored row on the same clock');
});

test('T-052: senders are independent and burst order is preserved', () => {
  const g = new Map();
  assert.equal(admitFix(g, 'a', T + 900_000, T, true), T);
  assert.equal(admitFix(g, 'b', T - 50, T, true), T - 50);
  assert.equal(admitFix(g, 'a', T + 901_000, T, true), T + 1);
  assert.equal(admitFix(g, 'a', undefined, T + 10, true), T + 10, 'no timestamp: receipt time');
});

test('T-052 wiring: broadcast, reconcile, poll and foreground seed all pass the gate', () => {
  const ctx = readSrc('frontend/src/context/AppContext.tsx');
  assert.equal(ctx.split('admitFix(\n').length - 1, 4);
  assert.ok(ctx.includes('fixGatesRef.current.clear()'), 'reset with the drive');
});
