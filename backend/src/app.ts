import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import sessionsRouter from './routes/sessions';
import musicRouter from './routes/youtubeMusic';

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);

// ─── CORS ───────────────────────────────────────────────────────────────────
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (mobile apps, Postman)
      if (!origin) return callback(null, true);
      if (
        allowedOrigins.length === 0 ||
        allowedOrigins.includes(origin) ||
        origin.startsWith('exp://') ||
        origin.startsWith('http://localhost')
      ) {
        callback(null, true);
      } else {
        callback(new Error(`CORS blocked: ${origin}`));
      }
    },
    credentials: true,
  })
);

// ─── BODY PARSING ────────────────────────────────────────────────────────────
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
          '64:13:7A:F8:28:F1:3F:55:C2:30:92:1D:8C:90:A0:B6:E9:62:3E:07:F2:A4:AB:F2:B5:42:D0:0C:57:F0:F6:28',
        ],
      },
    },
  ]);
});

// ─── WEB JOIN REDIRECT ────────────────────────────────────────────────────────
app.get('/join', (req, res) => {
  const rawCode = (req.query.code as string) || '';
  const code = rawCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  const deepLink = `paralleldrive://join?code=${encodeURIComponent(code)}`;
  const intentUrl = `intent://join?code=${encodeURIComponent(code)}#Intent;scheme=paralleldrive;package=com.abhaydharmale.paralleldrive;end`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>Join Parallel Drive</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: #0B0F19;
      color: #F0F3FC;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      padding: 24px 16px;
      text-align: center;
    }
    .card {
      background: #161E31;
      border: 1px solid #2B3754;
      border-radius: 20px;
      padding: 32px 24px;
      max-width: 420px;
      width: 100%;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
    }
    .icon {
      font-size: 48px;
      margin-bottom: 16px;
    }
    h1 {
      font-size: 24px;
      font-weight: 700;
      color: #FFFFFF;
      margin-bottom: 8px;
    }
    p {
      font-size: 14px;
      color: #A4B0C9;
      line-height: 1.5;
      margin-bottom: 24px;
    }
    .code-box {
      background: #212C45;
      border: 1px dashed #4B88FF;
      border-radius: 12px;
      padding: 16px;
      margin-bottom: 24px;
    }
    .code-label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 1px;
      color: #73A8FF;
      margin-bottom: 6px;
      font-weight: 600;
    }
    .code-val {
      font-size: 32px;
      font-weight: 800;
      letter-spacing: 6px;
      color: #FFFFFF;
      font-family: monospace;
    }
    .btn {
      display: block;
      width: 100%;
      background: #1E40AF;
      color: #FFFFFF;
      text-decoration: none;
      font-size: 16px;
      font-weight: 600;
      padding: 14px 20px;
      border-radius: 12px;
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
      border: 1px solid #353F57;
      color: #A4B0C9;
      font-size: 14px;
      padding: 10px 16px;
    }
    .copied {
      color: #4EDEA3;
      font-size: 12px;
      margin-top: 8px;
      display: none;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">🚗💨</div>
    <h1>Parallel Drive</h1>
    <p>You have been invited to a private drive session with proximity distance & synchronized music.</p>
    
    ${code ? `
    <div class="code-box">
      <div class="code-label">Drive Invite Code</div>
      <div class="code-val" id="driveCode">${code}</div>
    </div>
    <a href="${intentUrl}" class="btn" id="openAppBtn">Open in Parallel Drive</a>
    <button class="btn btn-secondary" onclick="copyCode()">Copy Code</button>
    <div class="copied" id="copySuccess">Drive code copied to clipboard!</div>
    ` : `
    <p>Please launch the Parallel Drive app to get started.</p>
    <a href="intent://join#Intent;scheme=paralleldrive;package=com.abhaydharmale.paralleldrive;end" class="btn">Open Parallel Drive</a>
    `}
  </div>

  <script>
    ${code ? `
    setTimeout(function() {
      // Try Android Intent URL first, falls back to deepLink
      var isAndroid = /android/i.test(navigator.userAgent);
      window.location.href = isAndroid ? "${intentUrl}" : "${deepLink}";
    }, 350);

    function copyCode() {
      if (navigator.clipboard) {
        navigator.clipboard.writeText("${code}").then(function() {
          var el = document.getElementById('copySuccess');
          if (el) el.style.display = 'block';
        });
      }
    }
    ` : ''}
  </script>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
});

// ─── ROUTES ──────────────────────────────────────────────────────────────────
app.use('/api/sessions', sessionsRouter);
app.use('/api/music', musicRouter);

// ─── 404 ─────────────────────────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ─── GLOBAL ERROR HANDLER ────────────────────────────────────────────────────
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[server error]', err.message);
  res.status(500).json({ error: 'Internal server error' });
});

export default app;
