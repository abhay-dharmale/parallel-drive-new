import { PRIVACY_PAGE_HTML } from './privacyPage';
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import sessionsRouter from './routes/sessions';
import musicRouter from './routes/youtubeMusic';
import revenuecatWebhookRouter from './routes/revenuecatWebhook';
import { razorpayPublicRouter, razorpayRouter } from './routes/razorpay';
import { authPreLimiter } from './middleware/rateLimit';
import { errorStatus } from './lib/asyncRoutes';

const app = express();
// Behind Vercel's proxy, req.ip is the proxy's address unless Express is
// told to trust it — every IP-keyed rate limit bucketed all users
// together (and the limiters ran before auth, so per-user keying never
// engaged either; routes now run requireAuth first).
app.set('trust proxy', 1);
// Don't advertise the framework/version to scanners.
app.disable('x-powered-by');
// Baseline headers on every response (JSON included): no MIME
// sniffing, no referrer leak of join codes / order ids in URLs.
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});
const PORT = parseInt(process.env.PORT || '3000', 10);

// ─── CORS ───────────────────────────────────────────────────────────────────
const isDev = process.env.NODE_ENV !== 'production';
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin header (native mobile apps, curl, server-to-server)
      if (!origin) return callback(null, true);

      // Check against explicitly configured allowlist
      if (allowedOrigins.length > 0 && allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      // Allow local development origins strictly in development mode
      if (
        isDev &&
        (origin.startsWith('http://localhost') || origin.startsWith('exp://'))
      ) {
        return callback(null, true);
      }

      // Fail closed: an empty or non-matching allowlist rejects browser origin requests
      return callback(new Error(`CORS blocked: ${origin}`));
    },
    credentials: true,
  })
);

// ─── BODY PARSING ────────────────────────────────────────────────────────────
// Razorpay webhook signature is HMAC over the RAW bytes: parse that
// one path as a Buffer before the JSON parser sees it (body-parser
// marks the body parsed, so express.json then skips it).
app.use(
  '/api/payments/razorpay/webhook',
  express.raw({ type: 'application/json', limit: '256kb' })
);
app.use(express.json({ limit: '1mb' }));

// ─── HEALTH ──────────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', ts: new Date().toISOString() });
});

// ─── ANDROID APP LINKS ASSETLINKS.JSON ─────────────────────────────────────────
app.get('/.well-known/assetlinks.json', (_req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.json([
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'com.abhaydharmale.paralleldrive',
        sha256_cert_fingerprints: [
          // Local release signing certificate — the key GitHub-release
          // APKs are signed with (main identity since the start).
          '64:13:7A:F8:28:F1:3F:55:C2:30:92:1D:8C:90:A0:B6:E9:62:3E:07:F2:A4:AB:F2:B5:42:D0:0C:57:F0:F6:28',
          // EAS cloud signing certificate — kept trusted so EAS-built
          // installs also verify App Links.
          '6C:03:33:5A:26:92:A2:B1:43:8B:08:D8:5A:ED:AF:BE:49:E1:43:C4:59:4B:48:EE:08:41:8B:13:F3:96:6B:4C',
        ],
      },
    },
  ]);
});

// ─── APPLE UNIVERSAL LINKS APPLE-APP-SITE-ASSOCIATION ─────────────────────────
app.get('/.well-known/apple-app-site-association', (_req, res) => {
  res.setHeader('Content-Type', 'application/json');
  const teamId = process.env.APPLE_TEAM_ID;
  if (!teamId) {
    // Fail closed: Do not fabricate a placeholder Team ID
    return res.status(503).json({
      error: 'Apple Team ID not configured. Set APPLE_TEAM_ID in environment.',
    });
  }
  res.json({
    applinks: {
      apps: [],
      details: [
        {
          appID: `${teamId}.com.abhaydharmale.paralleldrive`,
          paths: ['/join', '/join/*'],
        },
      ],
    },
  });
});

// ─── WEB JOIN REDIRECT & FALLBACK ─────────────────────────────────────────────
app.get(['/join', '/join/:code'], (req, res) => {
  const rawCode = (req.params.code || req.query.code || '') as string;
  const trimmed = rawCode.trim().toUpperCase();

  // Strict validation: exactly six alphanumeric characters.
  // Never silently truncate or accept incomplete/malformed codes.
  const isValidCode = /^[A-Z0-9]{6}$/.test(trimmed);
  const isMalformed = Boolean(rawCode.trim()) && !isValidCode;
  const code = isValidCode ? trimmed : null;

  const deepLink = code ? `paralleldrive://join?code=${encodeURIComponent(code)}` : 'paralleldrive://join';
  const intentUrl = code
    ? `intent://join?code=${encodeURIComponent(code)}#Intent;scheme=paralleldrive;package=com.abhaydharmale.paralleldrive;end`
    : 'intent://join#Intent;scheme=paralleldrive;package=com.abhaydharmale.paralleldrive;end';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>Parallel Drive — Join Drive</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: #060A1C;
      color: #EEF2FF;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
      text-align: center;
    }
    .card {
      background: #0F1631;
      border: 1px solid rgba(255, 255, 255, 0.09);
      border-radius: 28px;
      padding: 36px 26px;
      max-width: 420px;
      width: 100%;
      box-shadow: 0 20px 40px rgba(0, 0, 0, 0.6);
    }
    .badge {
      display: inline-flex;
      align-items: center;
      padding: 4px 12px;
      border-radius: 999px;
      background: rgba(77, 116, 255, 0.15);
      color: #4D74FF;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 16px;
    }
    .badge-error {
      background: rgba(239, 68, 68, 0.15);
      color: #EF4444;
    }
    h1 {
      font-size: 26px;
      font-weight: 700;
      color: #EEF2FF;
      margin-bottom: 8px;
      letter-spacing: -0.5px;
    }
    p {
      font-size: 15px;
      color: #8D96BD;
      line-height: 1.5;
      margin-bottom: 24px;
    }
    .code-box {
      background: #141D3D;
      border: 1px dashed rgba(77, 116, 255, 0.4);
      border-radius: 18px;
      padding: 18px;
      margin-bottom: 24px;
    }
    .code-label {
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 1px;
      color: #8D96BD;
      margin-bottom: 6px;
      font-weight: 600;
    }
    .code-val {
      font-size: 36px;
      font-weight: 800;
      letter-spacing: 6px;
      color: #EEF2FF;
      font-family: monospace;
    }
    .btn {
      display: block;
      width: 100%;
      background: #1B46F5;
      color: #FFFFFF;
      text-decoration: none;
      font-size: 17px;
      font-weight: 600;
      padding: 16px 20px;
      border-radius: 30px;
      margin-bottom: 12px;
      border: none;
      cursor: pointer;
      transition: background 0.2s;
    }
    .btn:hover {
      background: #2563EB;
    }
    .btn-secondary {
      background: transparent;
      border: 1px solid rgba(255, 255, 255, 0.15);
      color: #EEF2FF;
      font-size: 15px;
      padding: 12px 16px;
    }
    .privacy {
      font-size: 12px;
      color: #6B7391;
      margin-top: 18px;
      line-height: 1.4;
    }
    .copied {
      color: #5CE0A8;
      font-size: 13px;
      margin-top: 10px;
      display: none;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge ${isMalformed ? 'badge-error' : ''}">Parallel Drive</div>
    <h1>${isMalformed ? 'Invalid Invite Code' : 'Drive together. Stay private.'}</h1>
    <p>${
      isMalformed
        ? 'This invitation link has an invalid or incomplete code. Drive codes must be exactly 6 characters (e.g. KE8VFN).'
        : 'You have been invited to a private drive session with real-time distance and synchronized music.'
    }</p>
    
    ${
      code
        ? `
    <div class="code-box">
      <div class="code-label">Drive Invite Code</div>
      <div class="code-val" id="driveCode">${code}</div>
    </div>
    <a href="${intentUrl}" class="btn" id="openAppBtn">Open in Parallel Drive</a>
    <button class="btn btn-secondary" onclick="copyCode()">Copy Code</button>
    <div class="copied" id="copySuccess">Drive code copied to clipboard!</div>
    `
        : isMalformed
        ? `
    <a href="intent://join#Intent;scheme=paralleldrive;package=com.abhaydharmale.paralleldrive;end" class="btn">Launch Parallel Drive</a>
    `
        : `
    <p>Please launch the Parallel Drive app to get started.</p>
    <a href="intent://join#Intent;scheme=paralleldrive;package=com.abhaydharmale.paralleldrive;end" class="btn">Open Parallel Drive</a>
    `
    }
    <div class="privacy">Everyone in the drive can see your exact live location while the drive is active. Only join a drive with people you trust.</div>
  </div>

  <script>
    function copyCode() {
      var code = "${code || ''}";
      if (code && navigator.clipboard) {
        navigator.clipboard.writeText(code).then(function() {
          var el = document.getElementById('copySuccess');
          if (el) el.style.display = 'block';
        });
      }
    }
  </script>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // The join page is fully self-contained (inline style + one inline
  // script, no network): lock it down and refuse framing.
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; " +
      "img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
  );
  res.setHeader('Cache-Control', 'no-store');
  res.send(html);
});

app.get('/privacy', (_req, res) => {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
  );
  res.send(PRIVACY_PAGE_HTML);
});

// ─── ROUTES ──────────────────────────────────────────────────────────────────
// Bound garbage-token verification cost before any router runs auth.
app.use('/api', revenuecatWebhookRouter);
// Razorpay webhook + hosted checkout page: not user-authenticated,
// each route carries its own limiter (see routes/razorpay.ts).
app.use('/api/payments/razorpay', razorpayPublicRouter);
app.use('/api', authPreLimiter);
app.use('/api/payments/razorpay', razorpayRouter);
app.use('/api/sessions', sessionsRouter);
app.use('/api/music', musicRouter);

// ─── 404 ─────────────────────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ─── GLOBAL ERROR HANDLER ────────────────────────────────────────────────────
app.use((err: Error, _req: express.Request, res: express.Response, next: express.NextFunction) => {
  // Body-parser 4xx (malformed JSON 400, oversized 413) and CORS 403
  // are client errors, not 500s; async handler failures arrive here
  // via lib/asyncRoutes instead of hanging the request.
  const status = errorStatus(err);
  if (res.headersSent) {
    next(err);
    return;
  }
  if (status >= 500) console.error('[server error]', err?.message);
  res.status(status).json({ error: status >= 500 ? 'Internal server error' : 'Bad request' });
});

export default app;
