// optimise/full-review regression tests. Each block maps to one
// finding in OPTIMISE-REPORT.md (IDs in the test names).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));
const readSrc = (rel) => fs.readFileSync(path.join(repoRoot, rel), 'utf8');

function loadTsModule(relPath, stubs = {}) {
  const src = readSrc(relPath);
  const out = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out)(mod, mod.exports, (name) => {
    if (name in stubs) return stubs[name];
    throw new Error(`unstubbed import ${name} in ${relPath}`);
  });
  return mod.exports;
}

test('H1 async route safety: thrown and rejected handlers reach next(err)', async () => {
  const { catchAsync, withAsyncErrors, errorStatus, bodyString } = loadTsModule(
    'backend/src/lib/asyncRoutes.ts'
  );

  // Synchronous throw (the old create/join TypeError) is forwarded.
  let forwarded = null;
  catchAsync(() => {
    throw new TypeError('name.replace is not a function');
  })({}, {}, (err) => {
    forwarded = err;
  });
  assert.ok(forwarded instanceof TypeError);

  // Async rejection is forwarded instead of becoming unhandled.
  forwarded = null;
  catchAsync(async () => {
    throw new Error('upstream exploded');
  })({}, {}, (err) => {
    forwarded = err;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(forwarded?.message, 'upstream exploded');

  // Router patching wraps request handlers but leaves error middleware.
  const registered = [];
  const fakeRouter = {
    post(p, ...handlers) {
      registered.push(...handlers);
      return this;
    },
  };
  withAsyncErrors(fakeRouter);
  const plain = async () => {};
  const errorMw = (err, req, res, next) => next(err);
  fakeRouter.post('/x', plain, errorMw);
  assert.notEqual(registered[0], plain, 'request handler is wrapped');
  assert.equal(registered[1], errorMw, 'arity-4 error middleware is untouched');

  assert.equal(errorStatus({ status: 400, type: 'entity.parse.failed' }), 400);
  assert.equal(errorStatus({ status: 413 }), 413);
  assert.equal(errorStatus(new Error('CORS blocked: https://evil.example')), 403);
  assert.equal(errorStatus(new Error('boom')), 500);
  assert.equal(errorStatus({ status: 503 }), 500);

  assert.equal(bodyString(123), '');
  assert.equal(bodyString(['a']), '');
  assert.equal(bodyString({ toString: () => 'x' }), '');
  assert.equal(bodyString('abcdef', 3), 'abc');
});

test('H1 wiring: every router is wrapped and create/join/decision coerce body fields', () => {
  for (const rel of [
    'backend/src/routes/sessions.ts',
    'backend/src/routes/youtubeMusic.ts',
    'backend/src/routes/revenuecatWebhook.ts',
  ]) {
    assert.ok(readSrc(rel).includes('const router = withAsyncErrors(Router());'), `${rel} wrapped`);
  }
  const sessions = readSrc('backend/src/routes/sessions.ts');
  assert.ok(sessions.includes('bodyString(joinBody?.code, 32)'));
  assert.ok(sessions.includes('bodyString(joinBody?.displayName, 200)'));
  assert.ok(sessions.includes('bodyString(decisionBody?.checkinId, 64)'));
  assert.ok(!sessions.includes(".displayName ?? '';"), 'no raw displayName reads remain');
  const app = readSrc('backend/src/app.ts');
  assert.ok(app.includes('const status = errorStatus(err);'), 'error handler maps 4xx');
});
