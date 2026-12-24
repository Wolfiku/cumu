require('dotenv').config();
const express  = require('express');
const session  = require('express-session');
const SQLiteStore = require('connect-sqlite3')(session);
const path     = require('path');
const fs       = require('fs');
const http     = require('http');
const helmet   = require('helmet');
const morgan   = require('morgan');
const cors     = require('cors');

const { initDB, getDB, getConfig, setConfig, backupDatabase } = require('./db');
const { initAdminCode } = require('./adminCode');
const { createWsServer }    = require('./websocket');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');

const authRoutes  = require('./routes/auth');
const oauthRoutes = require('./routes/oauth');
const apiRoutes   = require('./routes/api');
const adminRoutes = require('./routes/admin');
const streamRoutes = require('./routes/stream');
const userRoutes  = require('./routes/user');
const syncRoutes  = require('./routes/sync');
const podcastRoutes = require('./routes/podcasts');
const socialRoutes = require('./routes/social');

const app = express();

const dataDir = path.join(__dirname, '../data');
if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

initDB();
require('./services/coverArt').initCoverSettings(getDB());
initAdminCode();
if (process.env.AUTO_LOGIN === 'true') {
  console.warn('[cumu] AUTO_LOGIN is no longer supported and is ignored: admins must log in with the admin login code.');
}

const config = getConfig();
const PORT = process.env.PORT || config.port || 3000;
const HOST = process.env.HOST || config.host || '0.0.0.0';

// ── Security & Logging ────────────────────────────────────────────────────────

// Behind a reverse proxy (nginx, Caddy, Traefik, NPM …) set TRUST_PROXY so the
// login limiter sees the real client IP from X-Forwarded-For. Accepts "true",
// a hop count ("1") or addresses/subnets ("loopback", "10.0.0.0/8").
// Off by default: without a proxy, the header could be faked by anyone.
if (process.env.TRUST_PROXY && process.env.TRUST_PROXY !== 'false') {
  const tp = process.env.TRUST_PROXY;
  app.set('trust proxy', tp === 'true' ? true : /^\d+$/.test(tp) ? Number(tp) : tp);
}

app.use(helmet({ contentSecurityPolicy: false }));
app.use(morgan('dev'));
// Cross-origin access: only this server itself, the cumu app (Capacitor WebView)
// and origins listed in CUMU_ALLOWED_ORIGINS (comma-separated) may call it with
// the user's session. Requests without an Origin header (apps, curl) stay allowed.
const ALLOWED_ORIGINS = new Set([
  'http://localhost', 'https://localhost', 'capacitor://localhost',
  ...(process.env.CUMU_ALLOWED_ORIGINS || '').split(',').map(o => o.trim().replace(/\/+$/, '')).filter(Boolean),
]);

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  let host;
  try { host = new URL(origin).host; } catch { return false; }
  if (host && host === req.headers.host) return true;
  const fwd = app.get('trust proxy') && req.headers['x-forwarded-host'];
  return !!fwd && host === String(fwd).split(',')[0].trim();
}

app.use(cors((req, callback) => callback(null, { origin: isAllowedOrigin(req), credentials: true })));

// A foreign site must not act with the user's session cookie, not even with
// requests the browser sends without asking (forms, simple uploads).
app.use((req, res, next) => {
  if (!isAllowedOrigin(req)) delete req.headers.cookie;
  next();
});
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

// ── Session (for web client legacy auth) ──────────────────────────────────────

app.use(session({
  store: new SQLiteStore({ db: 'sessions.db', dir: path.join(__dirname, '../data') }),
  secret: process.env.SESSION_SECRET || config.sessionSecret || 'cumu-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: process.env.SESSION_SECURE === 'true',
    sameSite: 'none',
    maxAge: 30 * 24 * 60 * 60 * 1000,
  },
}));

// ── Setup Guard ───────────────────────────────────────────────────────────────

const ALWAYS_ALLOWED = ['/css/', '/js/', '/fonts/', '/favicon', '/health'];
const SETUP_ALLOWED  = ['/auth/setup', '/auth/login', '/auth/logout', '/auth/me', '/user/', '/oauth/token', '/oauth/authorize'];

function isSetupDone() {
  try {
    const db = getDB();
    const userCount = db.prepare('SELECT count(*) as count FROM users').get();
    if (!userCount || userCount.count === 0) return false;
  } catch {
    return false;
  }
  const cfg = getConfig();
  return cfg.setupDone === true || cfg.setupDone === 'true';
}

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', uptime: process.uptime() });
});

app.use((req, res, next) => {
  if (ALWAYS_ALLOWED.some(p => req.path.startsWith(p))) return next();
  if (SETUP_ALLOWED.some(p => req.path.startsWith(p)))  return next();
  if (isSetupDone()) return next();
  if (req.path.startsWith('/api') || req.path.startsWith('/admin') || req.path.startsWith('/stream') || req.path.startsWith('/sync')) {
    return res.status(503).json({ error: 'Setup not complete.' });
  }
  return res.sendFile(path.join(__dirname, '../public/setup.html'));
});

// ── Static Assets ─────────────────────────────────────────────────────────────

app.use(express.static(path.join(__dirname, '../public')));

// ── API Routes ────────────────────────────────────────────────────────────────

// Songs in every answer carry the list of their artists
app.use(['/api', '/admin', '/user'], require('./services/songArtists').withArtists(getDB));

app.use('/auth',   authRoutes);
app.use('/oauth',  oauthRoutes);
app.use('/api',    socialRoutes);
app.use('/api',    apiRoutes);
app.use('/api/sync', syncRoutes);
app.use('/api/podcasts', podcastRoutes);
app.use('/admin',  adminRoutes);
app.use('/stream', streamRoutes);
app.use('/user',   userRoutes);

// ── SPA Fallback ──────────────────────────────────────────────────────────────

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, '../public/index.html'));
});

async function checkAutoSetup() {
  const autoSetup = process.env.AUTO_SETUP;
  const cfg = getConfig();
  if (autoSetup === 'true' && !isSetupDone()) {
    const db = getDB();
    const existingUser = db.prepare('SELECT count(*) as count FROM users').get();
    if (!existingUser || existingUser.count === 0) {
      const adminUser = process.env.ADMIN_USER || 'admin';
      const adminPass = process.env.ADMIN_PASS || 'admin';
      const hash = await bcrypt.hash(adminPass, 12);
      const id = uuidv4();
      db.prepare('INSERT INTO users (id, username, password, role) VALUES (?, ?, ?, ?)').run(id, adminUser, hash, 'admin');
      setConfig('setupDone', 'true');
      console.log(`[cumu] Explicit AUTO_SETUP complete: Created default admin user '${adminUser}'.`);
    } else {
      setConfig('setupDone', 'true');
    }
  }
}

function startBackgroundScanner() {
  const musicPath = adminRoutes.getScanPath();
  if (!fs.existsSync(musicPath)) {
    try { fs.mkdirSync(musicPath, { recursive: true }); } catch {}
  }
  
  // The startup check also resumes a scan that was interrupted by a restart.
  // Periodic checks start only after the startup work is done.
  prepareLibrary()
    .then(() => {
      // Automatic correction once a day (only once the safety backup exists)
      if (getConfig().libraryCleanupBackup) adminRoutes.scheduleLibraryCorrection();
      // Silence & loudness of every track (crossfade, void skipping, normalization)
      require('./services/audioAnalysis').startAudioAnalysis({
        isBusy: adminRoutes.isBusy,
        findFile: adminRoutes.findSongFile,
      });
      // A new recognition of the whole library that a restart interrupted
      require('./services/rematch').resume(adminRoutes.isBusy);
      setInterval(() => {
        try {
          adminRoutes.checkLibrary().catch(err => console.error('[cumu] Library scan error:', err.message));
        } catch (err) {
          console.error('[cumu] Library check error:', err.message);
        }
      }, 30000);
      return adminRoutes.checkLibrary();
    })
    .then(res => {
      if (res && res.added > 0) {
        console.log(`[cumu] Startup scan complete: ${res.added} new track(s) indexed.`);
      }
    })
    .catch(err => {
      console.error('[cumu] Initial library scan error:', err.message);
    });
}

// Automatic library cleanup on startup (merged album repair + automatic
// correction, which then also runs once a day).
// The database is backed up once before the first cleanup; if that backup
// fails, the cleanup is skipped and retried on the next start.
async function prepareLibrary() {
  if (!getConfig().libraryCleanupBackup) {
    const hasSongs = getDB().prepare('SELECT 1 FROM songs LIMIT 1').get();
    if (hasSongs) {
      try {
        const backupPath = await backupDatabase('before-library-cleanup');
        setConfig('libraryCleanupBackup', backupPath);
        console.log(`[cumu] Database backed up to ${backupPath}`);
      } catch (err) {
        console.error('[cumu] Database backup failed, skipping library cleanup:', err.message);
        return;
      }
    } else {
      setConfig('libraryCleanupBackup', 'not needed (empty library)');
    }
  }

  // Fresh backup before the album merge rules (collaborations, same release,
  // same album folder) run for the first time. Until it exists they are skipped.
  if (getConfig().albumMergeBackup !== 2) {
    if (getDB().prepare('SELECT 1 FROM songs LIMIT 1').get()) {
      try {
        const backupPath = await backupDatabase('before-album-merge');
        console.log(`[cumu] Database backed up to ${backupPath}`);
        setConfig('albumMergeBackup', 2);
      } catch (err) {
        console.error('[cumu] Database backup failed, album merging stays off until the next start:', err.message);
      }
    } else {
      setConfig('albumMergeBackup', 2);
    }
  }

  try {
    const res = await adminRoutes.repairMergedAlbums();
    if (res.split > 0) console.log(`[cumu] Repaired ${res.split} merged album(s).`);
  } catch (err) {
    console.error('[cumu] Album repair error:', err.message);
  }

  try {
    const res = adminRoutes.runLibraryCorrection('start');
    if (res.albums || res.songs) {
      console.log(`[cumu] Automatic correction: merged ${res.albums} duplicate album(s) and ${res.songs} duplicate song(s).`);
    }
  } catch (err) {
    console.error('[cumu] Automatic correction error:', err.message);
  }
}

// ── HTTP + WebSocket Server ───────────────────────────────────────────────────

const server = http.createServer(app);
createWsServer(server);

let listenHost = HOST;
let started = false;
server.on('error', (err) => {
  // A stored/explicit address that does not exist here (e.g. the NAS IP inside
  // a container) would otherwise crash cumu in a restart loop: listen on all
  // interfaces instead.
  if (!started && listenHost !== '0.0.0.0' && (err.code === 'EADDRNOTAVAIL' || err.code === 'EINVAL' || err.code === 'ENOTFOUND')) {
    console.warn(`[cumu] Cannot listen on ${listenHost}:${PORT} (${err.code}) — falling back to 0.0.0.0`);
    listenHost = '0.0.0.0';
    server.listen(PORT, listenHost);
    return;
  }
  console.error(`[cumu] Server error on ${listenHost}:${PORT}:`, err.message);
  if (!started) process.exit(1);
});

server.on('listening', async () => {
  if (started) return;
  started = true;
  await checkAutoSetup();
  startBackgroundScanner();
  // Artist pictures from fanart.tv (only with a key), a little after start
  setTimeout(() => {
    try { require('./services/artistArt').start(require('./db').getDB()); }
    catch (err) { console.error('[cumu] Artist pictures error:', err.message); }
  }, 60 * 1000).unref();
  console.log(`[cumu] Listening on ${listenHost}:${PORT}`);
  console.log(`[cumu] Server running at http://${listenHost === '0.0.0.0' ? 'localhost' : listenHost}:${PORT}`);
  console.log(`[cumu] WebSocket endpoint: ws://localhost:${PORT}/ws`);
  if (!isSetupDone()) {
    console.log('[cumu] First run — open the URL above to complete setup.');
  }
});

server.listen(PORT, listenHost);
