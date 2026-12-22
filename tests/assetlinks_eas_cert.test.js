const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8').replace(/\r\n/g, '\n');

const EAS_FINGERPRINT =
  '6C:03:33:5A:26:92:A2:B1:43:8B:08:D8:5A:ED:AF:BE:49:E1:43:C4:59:4B:48:EE:08:41:8B:13:F3:96:6B:4C';
const LOCAL_FINGERPRINT =
  '64:13:7A:F8:28:F1:3F:55:C2:30:92:1D:8C:90:A0:B6:E9:62:3E:07:F2:A4:AB:F2:B5:42:D0:0C:57:F0:F6:28';

test('assetlinks trusts the EAS signing certificate', () => {
  const app = read('backend/src/app.ts');
  const start = app.indexOf("app.get('/.well-known/assetlinks.json'");
  assert.ok(start >= 0, 'assetlinks route exists');
  const block = app.slice(start, app.indexOf('});', start));
  assert.ok(block.includes(EAS_FINGERPRINT), 'EAS fingerprint served');
  assert.ok(block.includes("package_name: 'com.abhaydharmale.paralleldrive'"));
  assert.ok(block.includes("'delegate_permission/common.handle_all_urls'"));
});

test('assetlinks trusts the local release signing certificate', () => {
  const app = read('backend/src/app.ts');
  const start = app.indexOf("app.get('/.well-known/assetlinks.json'");
  const block = app.slice(start, app.indexOf('});', start));
  assert.ok(block.includes(LOCAL_FINGERPRINT), 'local fingerprint served alongside EAS');
});
