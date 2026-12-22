'use strict';

/**
 * client.js — zero-dependency staging clients for the IDOR test.
 *
 * Uses only Node's global fetch + WebSocket (Node >= 22), i.e. the
 * same wire protocols the app uses:
 *   - Backend REST API with a Supabase user JWT as Bearer token.
 *   - Supabase Auth REST (anonymous sign-in, like the app).
 *   - PostgREST table/RPC access with anon key + user JWT, exactly
 *     what a modified client could attempt directly.
 *   - Supabase Realtime Phoenix protocol over WebSocket, joining
 *     private `session:<uuid>` channels the way the app does
 *     (frontend/src/context/AppContext.tsx: private:true).
 *
 * Nothing here logs URLs with credentials, tokens, or keys. Callers
 * pass all secrets in; results carry status + parsed body only.
 */

const DEFAULT_TIMEOUT_MS = 15000;

async function httpRequest(method, url, options) {
  const opts = options || {};
  const headers = Object.assign({}, opts.headers || {});
  let body;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.apikey) headers.apikey = opts.apikey;

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    opts.timeoutMs || DEFAULT_TIMEOUT_MS
  );
  try {
    const res = await fetch(url, {
      method,
      headers,
      body,
      signal: controller.signal,
      redirect: 'manual',
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

/** Backend API call. token=null sends no Authorization header. */
function backend(config, method, path, token, body) {
  return httpRequest(method, config.backendUrl + path, { token, body });
}

/**
 * Anonymous sign-in, mirroring the app (signInAnonymously).
 * Returns { id, accessToken } or throws with a redacted-safe message
 * (status + server error code only, never the key).
 */
async function anonSignIn(config) {
  const res = await httpRequest('POST', `${config.supabaseUrl}/auth/v1/signup`, {
    apikey: config.anonKey,
    token: config.anonKey,
    body: {},
  });
  const accessToken = res.json && res.json.access_token;
  const id = res.json && res.json.user && res.json.user.id;
  if (res.status !== 200 || !accessToken || !id) {
    const code =
      (res.json && (res.json.error_code || res.json.code || res.json.msg)) ||
      'unknown';
    throw new Error(
      `anonymous sign-in failed (HTTP ${res.status}, ${code}). ` +
        'Is "Allow anonymous sign-ins" enabled on the staging Supabase project?'
    );
  }
  return { id, accessToken };
}

async function signOut(config, accessToken) {
  try {
    await httpRequest('POST', `${config.supabaseUrl}/auth/v1/logout`, {
      apikey: config.anonKey,
      token: accessToken,
      body: {},
    });
  } catch {
    // Best-effort cleanup only.
  }
}

/** Admin-delete an auth user (staging service-role key only). */
async function adminDeleteUser(config, userId) {
  if (!config.serviceRoleKey) return false;
  try {
    const res = await httpRequest(
      'DELETE',
      `${config.supabaseUrl}/auth/v1/admin/users/${userId}`,
      { apikey: config.serviceRoleKey, token: config.serviceRoleKey }
    );
    return res.status === 200;
  } catch {
    return false;
  }
}

/**
 * Direct PostgREST access as a given identity:
 *   identity = { accessToken } for a signed-in user, or null for
 *   anon-key-only (no user JWT), or 'service' for the staging
 *   service-role key (cleanup/verification only, never an attacker).
 * Writes ask for return=representation so "zero rows affected" (RLS
 * silently filtering the write) is distinguishable from success.
 */
function postgrest(config, identity, method, path, body) {
  let token = config.anonKey;
  if (identity === 'service') token = config.serviceRoleKey;
  else if (identity && identity.accessToken) token = identity.accessToken;
  const headers = {};
  if (method !== 'GET') headers.Prefer = 'return=representation';
  return httpRequest(method, `${config.supabaseUrl}/rest/v1/${path}`, {
    apikey: identity === 'service' ? config.serviceRoleKey : config.anonKey,
    token,
    body,
    headers,
  });
}

const pgSelect = (config, identity, path) =>
  postgrest(config, identity, 'GET', path);
const pgInsert = (config, identity, table, row) =>
  postgrest(config, identity, 'POST', table, row);
const pgUpdate = (config, identity, path, patch) =>
  postgrest(config, identity, 'PATCH', path, patch);
const pgDelete = (config, identity, path) =>
  postgrest(config, identity, 'DELETE', path);
const pgRpc = (config, identity, fn, args) =>
  postgrest(config, identity, 'POST', `rpc/${fn}`, args || {});

/** REST broadcast to a realtime topic (private flag honoured server-side). */
function restBroadcast(config, identity, topic, event, payload, isPrivate) {
  return httpRequest('POST', `${config.supabaseUrl}/realtime/v1/api/broadcast`, {
    apikey: config.anonKey,
    token: identity && identity.accessToken ? identity.accessToken : config.anonKey,
    body: {
      messages: [
        { topic, event, payload, private: Boolean(isPrivate) },
      ],
    },
  });
}

/**
 * Minimal Supabase Realtime (Phoenix) client: join a channel
 * (private or public, optionally with postgres_changes), send
 * broadcasts, and record every broadcast/postgres_changes frame
 * received. Join outcome is explicit: 'ok' | 'error' | 'timeout' —
 * a security check must never treat silence as a pass.
 */
class RealtimeClient {
  constructor(config, identity) {
    this.config = config;
    this.identity = identity;
    this.ws = null;
    this.ref = 0;
    this.pendingJoins = new Map(); // ref -> resolve
    this.received = []; // {topic, event, payload}
    this.heartbeatTimer = null;
  }

  connect(timeoutMs) {
    const wsBase = this.config.supabaseUrl.replace(/^http/, 'ws');
    // The anon key rides in the query string (that is the Realtime
    // protocol); this URL is never logged.
    const url =
      `${wsBase}/realtime/v1/websocket` +
      `?apikey=${encodeURIComponent(this.config.anonKey)}&vsn=1.0.0`;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;
      const timer = setTimeout(() => {
        reject(new Error('realtime websocket connect timed out'));
      }, timeoutMs || DEFAULT_TIMEOUT_MS);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.heartbeatTimer = setInterval(() => {
          this.sendFrame('phoenix', 'heartbeat', {});
        }, 25000);
        if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
        resolve();
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('realtime websocket error'));
      });
      ws.addEventListener('message', (msg) => this.onMessage(msg));
    });
  }

  sendFrame(topic, event, payload, joinRef) {
    this.ref += 1;
    const frame = { topic, event, payload, ref: String(this.ref) };
    if (joinRef) frame.join_ref = joinRef;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(frame));
    }
    return frame.ref;
  }

  onMessage(msg) {
    let frame;
    try {
      frame = JSON.parse(String(msg.data));
    } catch {
      return;
    }
    if (frame.event === 'phx_reply' && this.pendingJoins.has(frame.ref)) {
      const resolve = this.pendingJoins.get(frame.ref);
      this.pendingJoins.delete(frame.ref);
      const status =
        frame.payload && frame.payload.status === 'ok' ? 'ok' : 'error';
      const reason =
        (frame.payload &&
          frame.payload.response &&
          (frame.payload.response.reason || frame.payload.response.message)) ||
        '';
      resolve({ status, reason: String(reason).slice(0, 120) });
      return;
    }
    if (frame.event === 'broadcast' || frame.event === 'postgres_changes') {
      this.received.push({
        topic: frame.topic,
        event: frame.event,
        payload: frame.payload,
      });
    }
  }

  /**
   * Join `session:<id>` (topic without the realtime: prefix).
   * options: { private: bool, postgresChanges: [{event,schema,table,filter}] }
   */
  join(topic, options, timeoutMs) {
    const opts = options || {};
    const fullTopic = `realtime:${topic}`;
    const payload = {
      config: {
        broadcast: { ack: false, self: false },
        presence: { key: '', enabled: false },
        postgres_changes: opts.postgresChanges || [],
        private: Boolean(opts.private),
      },
      access_token: this.identity.accessToken,
    };
    return new Promise((resolve) => {
      const ref = this.sendFrame(fullTopic, 'phx_join', payload);
      const timer = setTimeout(() => {
        this.pendingJoins.delete(ref);
        resolve({ status: 'timeout', reason: 'no join reply' });
      }, timeoutMs || 10000);
      this.pendingJoins.set(ref, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
    });
  }

  broadcast(topic, event, payload) {
    this.sendFrame(`realtime:${topic}`, 'broadcast', {
      type: 'broadcast',
      event,
      payload,
    });
  }

  /** Broadcast events received so far, optionally filtered by marker. */
  broadcastsWithMarker(marker) {
    return this.received.filter(
      (f) =>
        f.event === 'broadcast' &&
        f.payload &&
        f.payload.payload &&
        f.payload.payload.marker === marker
    );
  }

  postgresChanges() {
    return this.received.filter((f) => f.event === 'postgres_changes');
  }

  close() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    try {
      if (this.ws) this.ws.close();
    } catch {
      // Already closed.
    }
    this.ws = null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll until predicate() is true or timeout; returns final value. */
async function waitFor(predicate, timeoutMs, intervalMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return predicate();
    await sleep(intervalMs || 200);
  }
}

module.exports = {
  httpRequest,
  backend,
  anonSignIn,
  signOut,
  adminDeleteUser,
  pgSelect,
  pgInsert,
  pgUpdate,
  pgDelete,
  pgRpc,
  restBroadcast,
  RealtimeClient,
  sleep,
  waitFor,
};
