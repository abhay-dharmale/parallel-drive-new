// Shared behavioural harness for the hardening pass: loads real TS
// modules with stubbed native/network imports, and runs the real
// Express routers over loopback against an in-memory Supabase stub.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

const repoRoot = path.resolve(__dirname, '..', '..');
const ts = require(path.join(repoRoot, 'frontend/node_modules/typescript'));
const readSrc = (rel) =>
  fs.readFileSync(path.join(repoRoot, rel), 'utf8').replace(/\r\n/g, '\n');

const transpiled = new Map();
function transpile(rel) {
  if (!transpiled.has(rel)) transpiled.set(rel, compile(rel));
  return transpiled.get(rel);
}

function compile(rel) {
  return ts.transpileModule(readSrc(rel), {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
      jsx: ts.JsxEmit.React,
    },
  }).outputText;
}

/** Load one TS module; every import must be stubbed. */
function loadTsModule(rel, stubs = {}, globals = {}) {
  const mod = { exports: {} };
  const names = Object.keys(globals);
  new Function('module', 'exports', 'require', ...names, transpile(rel))(
    mod,
    mod.exports,
    (name) => {
      if (name in stubs) return stubs[name];
      throw new Error(`unstubbed import ${name} in ${rel}`);
    },
    ...names.map((n) => globals[n])
  );
  return mod.exports;
}

/**
 * Load a TS module graph: relative imports resolve to real source
 * unless their repo-relative path (no extension) is in `stubs`;
 * packages come from `pkgRoot`/node_modules unless stubbed by name.
 */
function loadGraph(rel, { stubs = {}, pkgRoot = 'backend' } = {}) {
  const cache = new Map();
  const load = (file) => {
    if (cache.has(file)) return cache.get(file).exports;
    const mod = { exports: {} };
    cache.set(file, mod);
    const dir = path.posix.dirname(file);
    new Function('module', 'exports', 'require', transpile(file))(mod, mod.exports, (name) => {
      if (name in stubs) return stubs[name];
      if (name.startsWith('.')) {
        const base = path.posix.normalize(path.posix.join(dir, name));
        if (base in stubs) return stubs[base];
        for (const ext of ['.ts', '.tsx', '/index.ts']) {
          if (fs.existsSync(path.join(repoRoot, base + ext))) return load(base + ext);
        }
        throw new Error(`cannot resolve ${name} from ${file}`);
      }
      if (name.startsWith('node:') || require('node:module').builtinModules.includes(name)) {
        return require(name);
      }
      return require(require.resolve(name, { paths: [path.join(repoRoot, pkgRoot)] }));
    });
    return mod.exports;
  };
  return load(rel);
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, label, ms = 3000) {
  const until = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await tick(5);
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

/**
 * Minimal in-memory PostgREST: tables of rows, eq/neq/is/in/gt/lt/lte
 * filters, embeds ignored. `hooks.before({table, op, filters, values})`
 * may mutate tables (race injection) or return {error} / {data}.
 */
function fakeSupabase({ tables = {}, rpc = {}, hooks = {} } = {}) {
  const calls = [];
  class Query {
    constructor(table) {
      this.table = table;
      this.op = 'select';
      this.filters = [];
      this.single_ = null;
      this.returning = true;
    }
    select(_cols, opts) {
      if (this.op !== 'select') this.returning = true;
      if (opts?.head) this.head = true;
      return this;
    }
    insert(v) { this.op = 'insert'; this.values = v; return this; }
    update(v) { this.op = 'update'; this.values = v; return this; }
    upsert(v, o) { this.op = 'upsert'; this.values = v; this.opts = o; return this; }
    delete() { this.op = 'delete'; return this; }
    eq(c, v) { this.filters.push([c, 'eq', v]); return this; }
    neq(c, v) { this.filters.push([c, 'neq', v]); return this; }
    is(c, v) { this.filters.push([c, 'is', v]); return this; }
    in(c, v) { this.filters.push([c, 'in', v]); return this; }
    gt(c, v) { this.filters.push([c, 'gt', v]); return this; }
    lt(c, v) { this.filters.push([c, 'lt', v]); return this; }
    lte(c, v) { this.filters.push([c, 'lte', v]); return this; }
    or() { return this; }
    order(c, o) { (this.sorts ??= []).push([c, o?.ascending === false ? -1 : 1]); return this; }
    limit(n) { this.max = n; return this; }
    single() { this.single_ = 'single'; return this; }
    maybeSingle() { this.single_ = 'maybe'; return this; }
    match(row) {
      return this.filters.every(([c, op, v]) => {
        const x = row[c] ?? null;
        if (op === 'eq') return x === v;
        if (op === 'neq') return x !== v;
        if (op === 'is') return x === v;
        if (op === 'in') return v.includes(x);
        if (op === 'gt') return x > v;
        if (op === 'lt') return x < v;
        return x <= v;
      });
    }
    async run() {
      const rec = { table: this.table, op: this.op, filters: this.filters, values: this.values };
      calls.push(rec);
      const forced = await hooks.before?.(rec);
      if (forced) return { data: null, error: null, ...forced };
      const rows = (tables[this.table] ??= []);
      let out;
      if (this.op === 'select') {
        out = rows.filter((r) => this.match(r)).map((r) => ({ ...r }));
        if (this.sorts) {
          out.sort((a, b) => {
            for (const [c, dir] of this.sorts) {
              if (a[c] !== b[c]) return ((a[c] ?? '') < (b[c] ?? '') ? -1 : 1) * dir;
            }
            return 0;
          });
        }
        if (this.max !== undefined) out = out.slice(0, this.max);
      }
      else if (this.op === 'update') {
        out = rows.filter((r) => this.match(r)).map((r) => ({ ...Object.assign(r, this.values) }));
      } else if (this.op === 'delete') {
        out = rows.filter((r) => this.match(r));
        tables[this.table] = rows.filter((r) => !this.match(r));
      } else {
        const list = Array.isArray(this.values) ? this.values : [this.values];
        out = list.map((v) => {
          if (this.op === 'upsert') {
            const keys = (this.opts?.onConflict ?? 'id').split(',').map((k) => k.trim());
            const hit = rows.find((r) => keys.every((k) => r[k] === v[k]));
            if (hit) return { ...Object.assign(hit, v) };
          }
          const row = { ...v };
          if (this.table === 'sessions' && !row.id) row.id = require('node:crypto').randomUUID();
          rows.push(row);
          return { ...row };
        });
      }
      if (this.head) return { data: null, error: null, count: out.length };
      if (this.single_) {
        if (out.length === 0) {
          return {
            data: null,
            error: this.single_ === 'single' ? { code: 'PGRST116', message: 'no rows' } : null,
          };
        }
        return { data: out[0], error: null };
      }
      return { data: out, error: null };
    }
    then(a, b) { return this.run().then(a, b); }
  }
  return {
    realOrder: true,
    tables,
    calls,
    from: (t) => new Query(t),
    rpc: async (name, args) => {
      calls.push({ op: 'rpc', name, args });
      if (!rpc[name]) return { data: null, error: { code: 'PGRST202', message: `${name} not found` } };
      return rpc[name](args, tables);
    },
  };
}

/** Real sessions router on loopback; Bearer <userId> authenticates. */
async function startSessionsApi(options = {}) {
  const supabase = fakeSupabase(options);
  supabase.auth = {
    getUser: async (token) =>
      token.startsWith('bad')
        ? { data: { user: null }, error: { status: 401, message: 'bad jwt' } }
        : { data: { user: { id: token } }, error: null },
  };
  const sbModule = { __esModule: true, default: supabase };
  const redis = new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async () => null) });
  const sessions = loadGraph('backend/src/routes/sessions.ts', {
    stubs: {
      'backend/src/services/supabaseClient': sbModule,
      'backend/src/services/redisService': { __esModule: true, default: redis },
      ...options.stubs,
    },
  });
  const express = require(path.join(repoRoot, 'backend/node_modules/express'));
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/sessions', sessions.default);
  app.use((err, _req, res, _next) => res.status(500).json({ error: String(err.message) }));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/api/sessions`;
  const call = async (method, url, user, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { authorization: `Bearer ${user}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return {
    call,
    supabase,
    tables: supabase.tables,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

module.exports = {
  repoRoot, readSrc, loadTsModule, loadGraph, fakeSupabase, startSessionsApi,
  tick, waitFor, deferred,
};
