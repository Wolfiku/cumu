/**
 * src/routes/admin.js
 * Comprehensive Admin API.
 * All routes require OAuth2 Bearer token with admin or creator role.
 *
 * User Management:       GET/POST/PUT/DELETE /admin/users
 * Library Management:    POST /admin/upload, PUT /admin/songs/:id, PUT /admin/albums/:id, DELETE, POST /admin/scan
 * Server Settings/Logs:  GET/PUT /admin/config, GET /admin/logs, GET /admin/stats
 * OAuth Client Mgmt:     GET/POST/DELETE /admin/oauth/clients
 */

'use strict';

const express = require('express');
const multer  = require('multer');
const path    = require('path');
const fs      = require('fs');
const { v4: uuidv4 } = require('uuid');
const bcrypt  = require('bcryptjs');
const { getDB, getConfig, setConfig, log, getOrCreateArtist } = require('../db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { getOrCreateAlbum, cleanupOrphanedAlbums, resolveEditedSongAlbum } = require('../services/albums');
const { dedupeLibrary, findDuplicateSong, getIgnoredFiles, ignoreFile, releaseIgnoredFiles } = require('../services/dedupe');
const artistArt = require('../services/artistArt');
const { testMistralKey } = require('../services/mistral');
const { recognizeSong, applyMatches, processSongLookup, chooseRecording } = require('../services/autoLookup');
const { readTags, parseFileName } = require('../services/tags');
const { setSongArtists, artistIdForCredit, creditsFromTags, creditsFromInput, applyArtistInput, cleanupOrphanedArtists } = require('../services/songArtists');
const acoustid = require('../services/acoustid');
const matching = require('../services/matching');
const rematch = require('../services/rematch');
const covers = require('../services/coverArt');


const router = express.Router();

// ── Multer upload setup ───────────────────────────────────────────────────────

const AUDIO_EXTS = ['.mp3', '.m4a', '.aac', '.alac', '.mp4', '.flac', '.ogg', '.wav', '.opus'];
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];

// Two music paths exist for historical reasons and must not be unified here:
// the scanner reads MUSIC_PATH first, while uploads, deletes and streaming
// (routes/stream.js) use the configured path. Changing either would move files
// away from where existing installations expect them.
// Exception: once an admin picked the folder explicitly (setup wizard with the
// path check, or the settings page), that folder is used for everything.
function getScanPath() {
  const cfg = getConfig();
  if (cfg.musicPathChosen === true && cfg.musicPath) return cfg.musicPath;
  return process.env.MUSIC_PATH || cfg.musicPath || path.join(process.cwd(), 'music');
}
function getStoragePath() {
  return getConfig().musicPath || path.join(process.cwd(), 'music');
}
// A song file may live under either path
function findSongFile(filename) {
  for (const base of new Set([getStoragePath(), getScanPath()])) {
    const filePath = path.join(base, filename);
    if (fs.existsSync(filePath)) return filePath;
  }
  return null;
}

// Uploads in progress: the automatic correction waits for them (an upload
// keeps album ids across several files)
let activeUploads = 0;

// Uploaded files land in the music folder before their songs are inserted.
// The background scan must not index them in the meantime.
const pendingUploads = new Set();

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const musicPath = getStoragePath();
    try {
      if (!fs.existsSync(musicPath)) fs.mkdirSync(musicPath, { recursive: true });
      cb(null, musicPath);
    } catch (err) { cb(err); }
  },
  filename: (req, file, cb) => {
    const name = `${uuidv4()}${path.extname(file.originalname).toLowerCase()}`;
    pendingUploads.add(name);
    cb(null, name);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 1024 * 1024 * 1024, files: 200, fields: 30 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (![...AUDIO_EXTS, ...IMAGE_EXTS].includes(ext)) {
      return cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE', file.fieldname));
    }
    cb(null, true);
  },
});

function handleUpload(req, res, next) {
  const mw = upload.fields([{ name: 'files', maxCount: 200 }, { name: 'cover', maxCount: 1 }]);
  mw(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      const messages = {
        LIMIT_FILE_SIZE:       'One or more files exceed the maximum allowed size (1 GB).',
        LIMIT_FILE_COUNT:      'Too many files in a single upload (max 200).',
        LIMIT_UNEXPECTED_FILE: 'Unsupported file type.',
        LIMIT_FIELD_COUNT:     'Too many form fields.',
      };
      return res.status(400).json({ error: messages[err.code] || `Upload error: ${err.code}` });
    }
    if (err.code === 'ENOSPC') return res.status(507).json({ error: 'Server out of disk space.' });
    return res.status(500).json({ error: err.message || 'Unexpected upload error.' });
  });
}

function mimeForExt(ext) {
  const map = {
    '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
    '.alac': 'audio/x-m4a', '.mp4': 'audio/mp4', '.flac': 'audio/flac',
    '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.opus': 'audio/ogg; codecs=opus',
  };
  return map[ext] || 'audio/mpeg';
}

/**
 * Tags of a file for indexing. `name` is what the file is or was called: it
 * stands in for a missing title ("Rammstein - Du hast.mp3").
 */
async function extractMeta(filePath, name = filePath) {
  const tags = await readTags(filePath);
  const fromName = tags.title ? {} : parseFileName(name);
  const artist = tags.artist || fromName.artist || null;
  return {
    ...tags,
    title: tags.title || fromName.title || path.basename(name, path.extname(name)),
    artist,
    albumArtistTag: tags.albumArtist,
    credits: creditsFromTags({ ...tags, artist }),
  };
}

/** The artist an album is credited to: the album artist tag, else the song's main artist. */
function albumArtistIdFor(db, meta, mainArtistId) {
  return meta.albumArtistTag ? artistIdForCredit(db, creditsFromTags({ artist: meta.albumArtistTag })[0]) : mainArtistId;
}

let _songColsCache = null;
function getSongCols(db) {
  if (_songColsCache) return _songColsCache;
  _songColsCache = new Set(db.prepare('PRAGMA table_info(songs)').all().map(r => r.name));
  return _songColsCache;
}

function insertSong(db, fields) {
  const cols = getSongCols(db);
  const candidate = {
    id: fields.id, title: fields.title, artist_id: fields.artist_id, album_id: fields.album_id,
    filename: fields.filename, duration: fields.duration, track_number: fields.track_number,
    genre: fields.genre, year: fields.year, is_audiobook: fields.is_audiobook,
    file_size: fields.file_size, cover: fields.cover, mime_type: fields.mime_type,
    is_user_edited: fields.is_user_edited, lookup_status: fields.lookup_status,
    original_name: fields.original_name, import_group: fields.import_group, disc_number: fields.disc_number,
  };
  const usable = Object.keys(candidate).filter(k => cols.has(k));
  db.prepare(`INSERT INTO songs (${usable.join(', ')}) VALUES (${usable.map(() => '?').join(', ')})`).run(...usable.map(k => candidate[k]));
}

// ── USER MANAGEMENT ───────────────────────────────────────────────────────────

router.get('/users', requireAdmin, (req, res) => {
  const db = getDB();
  const users = db.prepare('SELECT id, username, role, is_blocked, theme, created_at, updated_at FROM users ORDER BY created_at ASC').all();
  res.json(users);
});

router.post('/users', requireAdmin, async (req, res) => {
  const { username, password, role } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Missing fields' });
  const db = getDB();
  const hashed = await bcrypt.hash(password, 12);
  const id = uuidv4();
  try {
    db.prepare('INSERT INTO users (id, username, password, role) VALUES (?, ?, ?, ?)').run(id, username, hashed, role || 'user');
    log('info', 'admin', `User created: ${username}`);
    res.json({ id, username, role: role || 'user' });
  } catch (e) {
    res.status(400).json({ error: 'Username already taken' });
  }
});

router.put('/users/:id', requireAdmin, async (req, res) => {
  const db = getDB();
  const { role, is_blocked, password } = req.body;
  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(req.params.id);
  if (!user) return res.status(404).json({ error: 'User not found' });

  if (role !== undefined) {
    db.prepare('UPDATE users SET role = ?, updated_at = unixepoch() WHERE id = ?').run(role, req.params.id);
  }
  if (is_blocked !== undefined) {
    db.prepare('UPDATE users SET is_blocked = ?, updated_at = unixepoch() WHERE id = ?').run(is_blocked ? 1 : 0, req.params.id);
    log('info', 'admin', `User ${req.params.id} ${is_blocked ? 'blocked' : 'unblocked'}`);
  }
  if (password) {
    const hashed = await bcrypt.hash(password, 12);
    db.prepare('UPDATE users SET password = ?, updated_at = unixepoch() WHERE id = ?').run(hashed, req.params.id);
  }

  const updated = db.prepare('SELECT id, username, role, is_blocked, theme, created_at, updated_at FROM users WHERE id = ?').get(req.params.id);
  res.json(updated);
});

router.delete('/users/:id', requireAdmin, (req, res) => {
  const db = getDB();
  try { require('../services/playlistSharing').forgetUser(db, req.params.id); } catch (_) {}
  try { require('../services/social').forgetUser(db, req.params.id); } catch (_) {}
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id);
  log('info', 'admin', `User deleted: ${req.params.id}`);
  res.json({ success: true });
});

// ── LIBRARY — UPLOAD ──────────────────────────────────────────────────────────

async function processUpload(req, res) {
  const uploadedNames = Object.values(req.files || {}).flat().map(f => f.filename);
  activeUploads++;
  try {
    const db        = getDB();
    const coverFile = req.files?.cover?.[0];
    const songFiles = (req.files?.files || []).filter(f => AUDIO_EXTS.includes(path.extname(f.originalname).toLowerCase()));

    if (!songFiles.length) return res.status(400).json({ error: 'No audio files uploaded' });

    // A cover uploaded along with the songs goes to the cover folder
    const uploadedCover = coverFile ? await covers.moveIntoCoverDir(coverFile.path) : null;

    const results = [];
    let skipped = 0;
    // Files of one upload with the same album title and no album artist tag
    // form one album (e.g. a compilation dropped in as a folder)
    const batchAlbums = new Map();
    const importGroup = uuidv4();
    const toRecognize = [];
    for (const file of songFiles) {
      const ext      = path.extname(file.originalname).toLowerCase();
      const filePath = file.path;
      // Browsers send UTF-8 names, multer 1 reads them as Latin-1
      const originalName = Buffer.from(file.originalname, 'latin1').toString('utf8').includes('\ufffd')
        ? file.originalname : Buffer.from(file.originalname, 'latin1').toString('utf8');
      const meta     = await extractMeta(filePath, originalName);

      const credits     = req.body.artist ? creditsFromInput(db, req.body.artist) : meta.credits;
      const artistName  = req.body.artist      || meta.artist;
      const albumTitle  = req.body.album       || meta.album;
      const songTitle   = req.body.title       || meta.title;
      const genreName   = req.body.genre       || meta.genre;
      const isAudiobook = (req.body.isAudiobook === 'true' || req.body.isAudiobook === true) ? 1 : 0;
      const mime        = mimeForExt(ext);

      meta.genre = genreName; // override meta for getOrCreateAlbum

      const artistId      = artistIdForCredit(db, credits[0]);
      const albumArtistId = req.body.artist ? artistId : albumArtistIdFor(db, meta, artistId);
      const batchKey      = (!req.body.artist && !meta.albumArtistTag && albumTitle) ? String(albumTitle).trim().toLowerCase() : null;
      const albumId       = (batchKey && batchAlbums.get(batchKey)) || getOrCreateAlbum(db, albumTitle, albumArtistId, meta);
      if (batchKey && albumId && !batchAlbums.has(batchKey)) batchAlbums.set(batchKey, albumId);
      const fileSize      = fs.statSync(filePath).size;

      // Same song already in the library: drop the uploaded copy
      const existing = findDuplicateSong(db, { title: songTitle, artist_id: artistId, album_id: albumId, duration: meta.duration, file_size: fileSize, track_number: meta.track });
      if (existing) {
        try { fs.unlinkSync(filePath); } catch {}
        pendingUploads.delete(file.filename);
        cleanupOrphanedAlbums(db);
        skipped++;
        results.push({ id: existing.id, title: existing.title, artist: artistName, album: albumTitle, skipped: true });
        continue;
      }

      // One cover per album: the embedded artwork is only saved when the album
      // has none yet (before, every song of an album wrote its own copy)
      let coverFilename = null;
      const albumCover = albumId ? db.prepare('SELECT cover FROM albums WHERE id=?').get(albumId)?.cover : null;
      if (uploadedCover) {
        coverFilename = uploadedCover;
        if (albumId) db.prepare("UPDATE albums SET cover=?, cover_status='user' WHERE id=?").run(coverFilename, albumId);
      } else if (albumCover) {
        coverFilename = albumCover;
      } else if (meta.picture) {
        coverFilename = covers.saveCover(meta.picture.data, meta.picture.format);
        if (albumId) db.prepare("UPDATE albums SET cover=?, cover_status='embedded' WHERE id=?").run(coverFilename, albumId);
      }

      const userProvided = !!(req.body.artist || req.body.album || req.body.title || req.body.genre);
      const songId   = uuidv4();

      insertSong(db, {
        id: songId, title: songTitle, artist_id: artistId, album_id: albumId,
        filename: file.filename, duration: meta.duration, track_number: meta.track,
        genre: genreName, year: meta.year, is_audiobook: isAudiobook,
        file_size: fileSize, cover: coverFilename, mime_type: mime,
        is_user_edited: userProvided ? 1 : 0,
        original_name: originalName, import_group: importGroup, disc_number: meta.disc,
      });
      setSongArtists(db, songId, credits);
      if (isLookupEnabled() && !userProvided && !isAudiobook) toRecognize.push(songId);
      pendingUploads.delete(file.filename);

      results.push({ id: songId, title: songTitle, artist: artistName, album: albumTitle, genre: genreName, year: meta.year, codec: meta.codec });
    }

    // Recognize the new songs, then put them on albums together. What fails
    // (MusicBrainz down) becomes 'pending' and is retried by the next scan.
    const recognized = [];
    const failed = [];
    for (const id of toRecognize) {
      if (failed.length >= 2) { failed.push(id); continue; }
      try {
        if (await recognizeSong(id)) recognized.push(id);
      } catch (e) {
        failed.push(id);
        console.error(`[cumu] Direct upload lookup error for ${id}:`, e.message);
      }
    }
    if (recognized.length) applyMatches(recognized);
    for (const id of failed) db.prepare("UPDATE songs SET lookup_status = 'pending' WHERE id = ?").run(id);
    if (failed.length) scheduleLookupRetry(recognized.length > 0);
    for (const r of results.filter(x => !x.skipped)) {
      const now = db.prepare('SELECT s.title, s.genre, s.year, s.lookup_status, COALESCE(s.artist_credit, ar.name) AS artist, al.title AS album FROM songs s LEFT JOIN artists ar ON ar.id=s.artist_id LEFT JOIN albums al ON al.id=s.album_id WHERE s.id=?').get(r.id);
      if (now) Object.assign(r, now);
    }

    const uploaded = results.length - skipped;
    log('info', 'admin', `Uploaded ${uploaded} songs${skipped ? `, skipped ${skipped} already in the library` : ''}`);
    res.json({ success: true, uploaded, skipped, songs: results });

  } catch (err) {
    console.error('[cumu] upload error:', err);
    res.status(500).json({ error: 'Upload processing failed: ' + (err.message || 'unknown error') });
  } finally {
    // Anything not inserted is left to the regular scan
    for (const name of uploadedNames) pendingUploads.delete(name);
    activeUploads--;
    try { require("../services/audioAnalysis").queueAnalysis(); } catch (_) {}
    try { runLibraryCorrection('upload'); } catch (err) { console.error('[cumu] Automatic correction error:', err.message); }
  }
}

router.post('/upload', requireAdmin, handleUpload, processUpload);

// ── LIBRARY — SCAN ────────────────────────────────────────────────────────────

// Album of an already indexed song with this album title in the same folder.
// Lets compilations without album artist tag stay one album even though their
// tracks have different artists. The music root is excluded: it holds uploads
// of unrelated albums side by side.
function findAlbumInFolder(db, relativePath, albumTitle) {
  const dir = path.posix.dirname(relativePath);
  if (!albumTitle || dir === '.') return null;
  const likeDir = dir.replace(/[\\%_]/g, ch => '\\' + ch);
  const rows = db.prepare(`
    SELECT s.filename, s.album_id FROM songs s
    JOIN albums a ON a.id = s.album_id
    WHERE s.filename LIKE ? ESCAPE '\\' AND LOWER(TRIM(a.title)) = LOWER(TRIM(?))
  `).all(`${likeDir}/%`, albumTitle);
  const hit = rows.find(row => path.posix.dirname(row.filename) === dir);
  return hit ? hit.album_id : null;
}

// ── Scan job ──────────────────────────────────────────────────────────────────
// A scan runs entirely on the server, so closing the browser does not stop it:
//   1. new files in the music folder are indexed (tags read, song inserted),
//   2. every indexed song is recognized (services/matching.js) and put on its
//      album together with the rest of its folder. Songs waiting for it carry lookup_status = 'pending', so an
//      interrupted scan continues after a restart.
//   3. albums without cover get one (embedded artwork, then Cover Art
//      Archive), when covers are switched on. Albums not searched yet have
//      cover_status NULL, so this continues after a restart as well.
// The first scan of a fresh installation is started by an admin and blocks the
// web client until it is done. Later scans start on their own in the background.

const INITIAL_SCAN_THRESHOLD = 20;
// Used for time estimates until the running scan has measured its own speed
const DEFAULT_INDEX_MS  = 150;
const DEFAULT_LOOKUP_MS = 2500;
const DEFAULT_COVER_MS  = 2000;
// After this many network failures in a row the cover step stops and pauses
// (e.g. no internet), instead of failing album after album
const COVER_FAILURE_LIMIT = 3;
const COVER_BACKOFF_MS    = 30 * 60 * 1000;
const TIMING_WINDOW     = 25;

const scan = {
  running: false,
  initial: false,
  phase: 'idle',        // 'discovering' | 'indexing' | 'lookup' | 'covers' | 'idle'
  discovered: 0,        // audio files found so far while walking the folder
  musicPath: null,
  indexTotal: 0, indexDone: 0,
  lookupTotal: 0, lookupDone: 0,
  coverTotal: 0, coverDone: 0,
  current: null,
  startedAt: null,
  newFiles: 0,          // unindexed files found by the last check
  indexTimes: [],
  lookupTimes: [],
  coverTimes: [],
  lastResult: null,
  coverBackoffUntil: 0,
  coversRequested: false, // admin asked for covers once, even with automatic covers off
};

function average(times, fallback) {
  return times.length ? times.reduce((a, b) => a + b, 0) / times.length : fallback;
}
function recordTime(times, ms) {
  times.push(ms);
  if (times.length > TIMING_WINDOW) times.shift();
}

function isLookupEnabled() {
  return getConfig().autoLookupEnabled !== false;
}

function countPendingLookups(db) {
  return db.prepare("SELECT COUNT(*) AS c FROM songs WHERE lookup_status = 'pending'").get().c;
}

function coversWanted() {
  return (covers.isCoverAutoEnabled() || scan.coversRequested) && Date.now() >= scan.coverBackoffUntil;
}

function countPendingCovers(db) {
  return db.prepare('SELECT COUNT(*) AS c FROM albums WHERE cover IS NULL AND cover_status IS NULL').get().c;
}

// A fresh installation stays in initial mode until its first scan finished.
// A library that already holds enough processed songs never enters it.
function isInitialMode(db) {
  const cfg = getConfig();
  if (cfg.initialScanDone === true) return false;
  if (cfg.initialScanStarted === true) return true;
  const processed = db.prepare("SELECT COUNT(*) AS c FROM songs WHERE lookup_status IS NOT 'pending'").get().c;
  if (processed >= INITIAL_SCAN_THRESHOLD) {
    setConfig('initialScanDone', true);
    return false;
  }
  return true;
}

function getExistingScanPath() {
  const musicPath = getScanPath();
  if (!fs.existsSync(musicPath)) {
    try { fs.mkdirSync(musicPath, { recursive: true }); } catch {}
  }
  return fs.existsSync(musicPath) ? musicPath : null;
}

// Walks the music folder without blocking the server (large NAS libraries can
// take minutes) and reports progress: onProgress(foundCount, currentFolder)
async function listAudioFiles(baseDir, onProgress) {
  const results = [];
  const stack = [baseDir];
  let lastReport = 0;
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && AUDIO_EXTS.includes(path.extname(entry.name).toLowerCase())) {
        results.push({ fullPath, relativePath: path.relative(baseDir, fullPath).replace(/\\/g, '/') });
      }
    }
    if (onProgress && Date.now() - lastReport > 250) {
      lastReport = Date.now();
      onProgress(results.length, path.relative(baseDir, dir).replace(/\\/g, '/') || '/');
    }
  }
  if (onProgress) onProgress(results.length, null);
  return results;
}

async function findNewFiles(db, musicPath, onProgress) {
  const allAudioFiles = await listAudioFiles(musicPath, onProgress);
  const known = new Set([...db.prepare('SELECT filename FROM songs').all().map(r => r.filename), ...getIgnoredFiles(db)]);
  return allAudioFiles.filter(item => !known.has(item.relativePath) && !pendingUploads.has(item.relativePath));
}

// Returns true when the file was added as a new song
async function indexFile(db, item) {
  const meta = await extractMeta(item.fullPath);
  // Indexed by an upload while the tags were being read
  if (pendingUploads.has(item.relativePath) || db.prepare('SELECT 1 FROM songs WHERE filename = ?').get(item.relativePath)) return false;

  const ext      = path.extname(item.relativePath).toLowerCase();
  const artistId = artistIdForCredit(db, meta.credits[0]);
  const albumId  = (!meta.albumArtistTag && findAlbumInFolder(db, item.relativePath, meta.album))
    || getOrCreateAlbum(db, meta.album, albumArtistIdFor(db, meta, artistId), meta);
  const fileSize = fs.statSync(item.fullPath).size;

  // Another file with the same song is already indexed: don't add it twice
  const existing = findDuplicateSong(db, { title: meta.title, artist_id: artistId, album_id: albumId, duration: meta.duration, file_size: fileSize, track_number: meta.track });
  if (existing) {
    ignoreFile(db, item.relativePath, existing.id);
    cleanupOrphanedAlbums(db);
    return false;
  }

  const songId = uuidv4();
  insertSong(db, {
    id: songId, title: meta.title, artist_id: artistId, album_id: albumId,
    filename: item.relativePath, duration: meta.duration, track_number: meta.track,
    genre: meta.genre, year: meta.year, is_audiobook: 0,
    file_size: fileSize, cover: null, mime_type: mimeForExt(ext),
    is_user_edited: 0, lookup_status: 'pending', disc_number: meta.disc,
  });
  setSongArtists(db, songId, meta.credits);
  return true;
}

// Only recognizes the song; the scan applies whole folders afterwards
async function lookupScannedSong(db, song) {
  let status = 'error';
  let outcome = null;
  try {
    if (song.is_user_edited || song.is_audiobook) {
      status = 'skipped';
    } else {
      const result = await recognizeSong(song.id);
      // applyMatches replaces 'recognized' with the outcome
      status = result ? 'recognized' : 'skipped';
      outcome = result?.status || 'skipped';
    }
  } catch (err) {
    console.error(`[cumu] Scan lookup error for ${song.id}:`, err.message);
    if (/nicht erreichbar|not reachable/.test(err.message)) outcome = 'offline';
  } finally {
    // Always leave 'pending', or the lookup loop would pick the song again
    db.prepare('UPDATE songs SET lookup_status = ? WHERE id = ?').run(status, song.id);
  }
  return outcome || status;
}

// Albums are decided for a folder at a time. When a folder is cut by one of
// these steps, the songs already applied are taken into account again.
const APPLY_EVERY = 25;

// MusicBrainz or AcoustID down or overloaded: the scan stops asking after some
// failures in a row, and the songs left are tried again later by themselves.
const OFFLINE_LIMIT = 3;
const RETRY_MIN_MS = 10 * 60 * 1000;
const RETRY_MAX_MS = 6 * 60 * 60 * 1000;
let retryDelay = RETRY_MIN_MS;
let retryTimer = null;
function scheduleLookupRetry(progress = false) {
  if (progress) retryDelay = RETRY_MIN_MS;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (!isLookupEnabled()) return;
    if (router.isBusy()) return scheduleLookupRetry();
    runLibraryScan().catch(err => console.error('[cumu] Lookup retry error:', err.message));
  }, retryDelay);
  retryTimer.unref();
  retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
}

// Only one scan runs at a time; overlapping calls share the running scan.
// (Two scans in parallel would both see the same new files and add them twice.)
let runningScan = null;
function runLibraryScan() {
  if (!runningScan) {
    runningScan = scanLibrary().finally(() => {
      runningScan = null;
      // The lookup may have moved songs between albums: tidy up right away
      try { runLibraryCorrection('scan'); } catch (err) { console.error('[cumu] Automatic correction error:', err.message); }
      // New artists: their pictures from fanart.tv (only with a key)
      try { artistArt.start(getDB()); } catch (err) { console.error('[cumu] Artist pictures error:', err.message); }
      try { require('../services/audioAnalysis').queueAnalysis(); } catch (_) {}
    });
  }
  return runningScan;
}

async function scanLibrary() {
  const db = getDB();
  const musicPath = getExistingScanPath();

  Object.assign(scan, {
    running: true, initial: isInitialMode(db), phase: 'discovering',
    indexTotal: 0, indexDone: 0, lookupTotal: 0, lookupDone: 0,
    coverTotal: 0, coverDone: 0,
    discovered: 0, musicPath,
    current: null, startedAt: Date.now(),
  });

  try {
    // Lookups that failed last time (e.g. MusicBrainz was down) are retried
    db.prepare("UPDATE songs SET lookup_status = 'pending' WHERE lookup_status = 'error'").run();
    if (coversWanted()) db.prepare("UPDATE albums SET cover_status = NULL WHERE cover IS NULL AND cover_status = 'error'").run();

    // 0. Find audio files in the music folder
    const newFiles = musicPath ? await findNewFiles(db, musicPath, (found, folder) => {
      scan.discovered = found;
      scan.current = folder;
    }) : [];

    // 1. Index new files
    scan.phase = 'indexing';
    scan.current = null;
    scan.indexTotal  = newFiles.length;
    scan.lookupTotal = isLookupEnabled() ? countPendingLookups(db) + newFiles.length : 0;
    // A scan without anything to do does not count as the first scan
    scan.initial = scan.initial && (scan.indexTotal > 0 || scan.lookupTotal > 0);
    if (scan.initial) setConfig('initialScanStarted', true);

    let added = 0;
    for (const item of newFiles) {
      scan.current = item.relativePath;
      const started = Date.now();
      try {
        if (await indexFile(db, item)) added++;
      } catch (e) {
        console.error(`[cumu] Scan error for ${item.relativePath}:`, e.message);
      }
      recordTime(scan.indexTimes, Date.now() - started);
      scan.indexDone++;
    }
    scan.newFiles = 0;
    if (added > 0) log('info', 'admin', `Library scan: ${added} new songs added`);

    // 2. Look up every song the scan indexed (including leftovers of an
    //    interrupted scan). Stops early if the lookup is switched off meanwhile.
    const counts = { matched: 0, review: 0, unmatched: 0, skipped: 0, error: 0 };
    scan.phase = 'lookup';
    const nextPending = db.prepare(`
      SELECT s.id, s.title, s.is_user_edited, s.is_audiobook, ar.name AS artist_name
      FROM songs s LEFT JOIN artists ar ON ar.id = s.artist_id
      WHERE s.lookup_status = 'pending' ORDER BY s.created_at, s.filename LIMIT 1
    `);
    let batch = [];
    let offlineInRow = 0;
    let offline = 0;
    while (isLookupEnabled() && offlineInRow < OFFLINE_LIMIT) {
      const song = nextPending.get();
      if (!song) break;
      scan.lookupTotal = scan.lookupDone + countPendingLookups(db);
      scan.current = song.artist_name ? `${song.artist_name} – ${song.title}` : song.title;
      const started = Date.now();
      const status = await lookupScannedSong(db, song);
      counts[status === 'offline' ? 'error' : status]++;
      if (status === 'offline') { offline++; offlineInRow++; }
      if (['matched', 'review', 'unmatched'].includes(status)) { batch.push(song.id); offlineInRow = 0; }
      // Titles and artists show up along the way, not only at the end
      if (batch.length >= APPLY_EVERY) { applyMatches(batch); batch = []; }
      if (!song.is_user_edited) recordTime(scan.lookupTimes, Date.now() - started);
      scan.lookupDone++;
    }
    if (batch.length) applyMatches(batch);
    if (offline) scheduleLookupRetry(counts.matched + counts.review + counts.unmatched > 0);
    if (scan.lookupDone > 0) {
      log('info', 'metadata', `Library scan lookup: ${counts.matched} matched, ${counts.review} to check, ${counts.unmatched} without match, ${counts.error} failed`);
    }

    // The library is usable now: the first scan no longer locks the client
    // while the covers are added
    if (scan.initial) setConfig('initialScanDone', true);
    scan.initial = false;

    // 3. Covers for albums that have none
    const coverCounts = await addMissingCovers(db);

    scan.lastResult = { finishedAt: Date.now(), added, found: scan.discovered, musicPath, ...counts, covers: coverCounts };
    return { scanned: newFiles.length, added, musicPath, ...counts, covers: coverCounts };
  } finally {
    Object.assign(scan, { running: false, phase: 'idle', current: null });
  }
}

async function addMissingCovers(db) {
  const result = { found: 0, embedded: 0, none: 0, error: 0 };
  if (!coversWanted()) return result;
  scan.coversRequested = false;
  scan.phase = 'covers';
  scan.current = null;
  const nextAlbum = db.prepare(`
    SELECT a.*, ar.name AS artist_name FROM albums a LEFT JOIN artists ar ON ar.id = a.artist_id
    WHERE a.cover IS NULL AND a.cover_status IS NULL ORDER BY a.created_at LIMIT 1
  `);
  let failuresInRow = 0;
  for (;;) {
    const album = nextAlbum.get();
    if (!album) break;
    scan.coverTotal = scan.coverDone + countPendingCovers(db);
    scan.current = album.artist_name ? `${album.artist_name} – ${album.title}` : album.title;
    const started = Date.now();
    try {
      const status = await covers.updateAlbumCover(db, album, { findSongFile });
      if (result[status] !== undefined) result[status]++;
      failuresInRow = 0;
    } catch (err) {
      result.error++;
      console.error(`[cumu] Cover lookup failed for "${album.title}":`, err.message);
      if (++failuresInRow >= COVER_FAILURE_LIMIT) {
        scan.coverBackoffUntil = Date.now() + COVER_BACKOFF_MS;
        log('warn', 'metadata', `Cover search paused for 30 minutes: ${err.message}`);
        break;
      }
    }
    recordTime(scan.coverTimes, Date.now() - started);
    scan.coverDone++;
  }
  if (scan.coverDone > 0) {
    log('info', 'metadata', `Covers: ${result.found} downloaded, ${result.embedded} from files, ${result.none} without cover${result.error ? `, ${result.error} failed` : ''}`);
  }
  return result;
}

// Periodic check: finds new files and starts a background scan when there is
// work. The first scan of a fresh installation waits until an admin starts it.
async function checkLibrary() {
  if (runningScan) return runningScan;
  const db = getDB();
  const musicPath = getExistingScanPath();
  scan.newFiles = musicPath ? (await findNewFiles(db, musicPath)).length : 0;
  if (runningScan) return runningScan; // a scan started while we were looking
  // While a retry is planned (MusicBrainz down), waiting songs are no reason to scan
  const pending = isLookupEnabled() && !retryTimer ? countPendingLookups(db) : 0;
  const pendingCovers = coversWanted() ? countPendingCovers(db) : 0;
  if (!scan.newFiles && !pending && !pendingCovers) return Promise.resolve(null);
  if (isInitialMode(db) && getConfig().initialScanStarted !== true) return Promise.resolve(null);
  return runLibraryScan();
}

function getScanStatus() {
  const db = getDB();
  const lookupOn  = isLookupEnabled();
  const pending   = lookupOn ? countPendingLookups(db) : 0;
  const initial   = isInitialMode(db);
  const avgIndex  = average(scan.indexTimes, DEFAULT_INDEX_MS);
  const avgLookup = average(scan.lookupTimes, DEFAULT_LOOKUP_MS);
  const avgCover  = average(scan.coverTimes, DEFAULT_COVER_MS);
  const coversOn  = coversWanted();
  const pendingCovers = coversOn ? countPendingCovers(db) : 0;

  let doneMs = 0, remainingMs;
  if (scan.running) {
    // Covers not counted yet: those of albums that exist now (new songs can
    // add a few more)
    const coverTotal = scan.phase === 'covers' ? scan.coverTotal : pendingCovers;
    doneMs = scan.indexDone * avgIndex + scan.lookupDone * avgLookup + scan.coverDone * avgCover;
    remainingMs = (scan.indexTotal - scan.indexDone) * avgIndex
      + Math.max(0, scan.lookupTotal - scan.lookupDone) * avgLookup
      + (coversOn || scan.phase === 'covers' ? Math.max(0, coverTotal - scan.coverDone) * avgCover : 0);
  } else {
    remainingMs = scan.newFiles * avgIndex + (lookupOn ? (scan.newFiles + pending) * avgLookup : 0);
  }
  const workWaiting = scan.newFiles > 0 || pending > 0;

  return {
    running:    scan.running,
    phase:      scan.phase,
    // The client is locked while the first scan of a fresh installation is
    // waiting to be started or running
    blocking:   scan.running ? scan.initial : (initial && workWaiting),
    needsStart: !scan.running && initial && workWaiting,
    newFiles:   scan.newFiles,
    pending,
    lookupEnabled: lookupOn,
    coversEnabled: coversOn || scan.phase === 'covers',
    pendingCovers,
    discovered: scan.discovered || 0,
    musicPath:  scan.running && scan.musicPath ? scan.musicPath : getScanPath(),
    index:      { done: scan.indexDone, total: scan.indexTotal },
    lookup:     { done: scan.lookupDone, total: scan.lookupTotal },
    covers:     { done: scan.coverDone, total: scan.coverTotal },
    current:    scan.current,
    progress:   scan.running && doneMs + remainingMs > 0 ? doneMs / (doneMs + remainingMs) : 0,
    etaSeconds: Math.round(remainingMs / 1000),
    startedAt:  scan.startedAt,
    lastResult: scan.lastResult,
  };
}

router.get('/scan/status', requireAuth, (req, res) => {
  res.json(getScanStatus());
});

// Starts a scan in the background and returns right away; progress is read
// from GET /admin/scan/status
router.post('/scan', requireAdmin, (req, res) => {
  runLibraryScan().catch(err => console.error('[cumu] Library scan error:', err.message));
  res.json({ success: true, ...getScanStatus() });
});

// ── LIBRARY — EDIT ────────────────────────────────────────────────────────────

router.put('/songs/:id', requireAdmin, (req, res) => {
  try {
    const db = getDB();
    const { title, artist, album, genre, year, track_number, is_audiobook } = req.body;
    const song = db.prepare('SELECT * FROM songs WHERE id=?').get(req.params.id);
    if (!song) return res.status(404).json({ error: 'Song not found' });

    let artistId = song.artist_id;
    if (artist !== undefined) artistId = applyArtistInput(db, song, artist);
    let albumId = song.album_id;
    if (album !== undefined) albumId = album ? resolveEditedSongAlbum(db, song, album, artistId, { year, genre }) : null;

    db.prepare('UPDATE songs SET title=COALESCE(?,title), artist_id=?, album_id=?, genre=COALESCE(?,genre), year=COALESCE(?,year), track_number=COALESCE(?,track_number), is_audiobook=COALESCE(?,is_audiobook), is_user_edited=1 WHERE id=?')
      .run(title || null, artistId, albumId, genre || null, year || null, track_number || null, is_audiobook != null ? (is_audiobook ? 1 : 0) : null, req.params.id);
    cleanupOrphanedAlbums(db);
    cleanupOrphanedArtists(db);

    res.json(db.prepare('SELECT * FROM songs WHERE id=?').get(req.params.id));
  } catch (err) {
    res.status(500).json({ error: 'Failed to save: ' + err.message });
  }
});


router.put('/albums/:id', requireAdmin, (req, res) => {
  try {
    const db = getDB();
    const { title, artist, year, genre, is_audiobook } = req.body;
    const album = db.prepare('SELECT * FROM albums WHERE id=?').get(req.params.id);
    if (!album) return res.status(404).json({ error: 'Album not found' });

    let artistId = album.artist_id;
    if (artist !== undefined) artistId = artist ? getOrCreateArtist(db, artist) : null;
    db.prepare('UPDATE albums SET title=COALESCE(?,title), artist_id=?, year=COALESCE(?,year), genre=COALESCE(?,genre), is_user_edited=1 WHERE id=?')
      .run(title || null, artistId, year || null, genre || null, req.params.id);
    // Renamed: the old MusicBrainz match no longer applies, and an album that
    // had no cover is searched again under its new name
    if ((title && title !== album.title) || artistId !== album.artist_id) {
      db.prepare("UPDATE albums SET mb_release_id = NULL, mb_release_group_id = NULL, cover_status = CASE WHEN cover IS NULL THEN NULL ELSE cover_status END WHERE id = ?").run(req.params.id);
    }

    if (is_audiobook != null) {
      db.prepare('UPDATE songs SET is_audiobook=? WHERE album_id=?').run(is_audiobook ? 1 : 0, req.params.id);
    }
    res.json(db.prepare('SELECT * FROM albums WHERE id=?').get(req.params.id));
  } catch (err) {
    res.status(500).json({ error: 'Failed to save: ' + err.message });
  }
});

router.delete('/songs/:id', requireAdmin, (req, res) => {
  const db = getDB();
  const musicPath = getStoragePath();
  const song = db.prepare('SELECT * FROM songs WHERE id=?').get(req.params.id);
  if (!song) return res.status(404).json({ error: 'Not found' });
  try { fs.unlinkSync(path.join(musicPath, song.filename)); } catch {}
  db.prepare('DELETE FROM play_history WHERE song_id=?').run(req.params.id);
  db.prepare('DELETE FROM playlist_songs WHERE song_id=?').run(req.params.id);
  db.prepare('DELETE FROM library WHERE song_id=?').run(req.params.id);
  db.prepare('DELETE FROM songs WHERE id=?').run(req.params.id);
  releaseIgnoredFiles(db, req.params.id);
  log('info', 'admin', `Song deleted: ${req.params.id}`);
  res.json({ success: true });
});

router.delete('/albums/:id', requireAdmin, (req, res) => {
  const db = getDB();
  const musicPath = getStoragePath();
  const songs = db.prepare('SELECT * FROM songs WHERE album_id=?').all(req.params.id);
  for (const s of songs) {
    try { fs.unlinkSync(path.join(musicPath, s.filename)); } catch {}
    db.prepare('DELETE FROM play_history WHERE song_id=?').run(s.id);
    db.prepare('DELETE FROM playlist_songs WHERE song_id=?').run(s.id);
    db.prepare('DELETE FROM library WHERE song_id=?').run(s.id);
    db.prepare('DELETE FROM songs WHERE id=?').run(s.id);
    releaseIgnoredFiles(db, s.id);
  }
  db.prepare('DELETE FROM albums WHERE id=?').run(req.params.id);
  log('info', 'admin', `Album deleted: ${req.params.id}`);
  res.json({ success: true });
});

// ── SERVER CONFIG & LOGS ──────────────────────────────────────────────────────

router.get('/config', requireAdmin, (req, res) => {
  const cfg = getConfig();
  res.json({
    port:                   cfg.port || 3000,
    host:                   cfg.host || '0.0.0.0',
    musicPath:              cfg.musicPath || '',
    maxStorageGb:           cfg.maxStorageGb || 50,
    enablePodcasts:         cfg.enablePodcasts !== false,
    enablePublicPodcasts:   cfg.enablePublicPodcasts === true,
    podcastApiSource:       cfg.podcastApiSource || 'itunes',
    podcastIndexKey:        cfg.podcastIndexKey || '',
    podcastIndexSecret:     cfg.podcastIndexSecret || '',
    customPodcastFeeds:     cfg.customPodcastFeeds || [],
    autoLookupEnabled:      cfg.autoLookupEnabled !== false,
    mistralApiKey:          cfg.mistralApiKey || '',
    enableAiCorrection:     cfg.enableAiCorrection === true,
    aiModel:                cfg.aiModel || 'mistral-small-latest',
    fanartApiKey:           cfg.fanartApiKey || '',
    acoustidApiKey:         cfg.acoustidApiKey || '',
    coverPath:              covers.getCoverPath(),
    coverPathDefault:       covers.getDefaultCoverPath(),
    coverAutoEnabled:       covers.isCoverAutoEnabled(),
    coverOnlineEnabled:     covers.isCoverOnlineEnabled(),
  });
});

const { validateMusicPath, inspectMusicPath, inspectCoverPath, validateCoverPath } = require('../utils/pathValidator');

const coverPathOpts = () => ({ musicPaths: [getStoragePath(), getScanPath()] });

// Sets the cover folder and moves the existing covers there (in the background:
// a large library can take a moment). Returns an error message or null.
async function setCoverPath(rawPath) {
  const target = String(rawPath || '').trim() || covers.getDefaultCoverPath();
  const check = await validateCoverPath(target, coverPathOpts());
  if (!check.ok) return check.error;
  setConfig('coverPath', check.path);
  covers.relocateCovers(getDB())
    .then(r => { if (r.moved || r.failed) log(r.failed ? 'warn' : 'info', 'admin', `Covers moved to ${check.path}: ${r.moved} moved${r.failed ? `, ${r.failed} failed` : ''}`); })
    .catch(err => log('error', 'admin', `Moving covers failed: ${err.message}`));
  return null;
}

// Starts a scan that adds missing covers, even with automatic covers off
function startCoverScan() {
  scan.coversRequested = true;
  scan.coverBackoffUntil = 0;
  const run = runningScan
    // A scan past its cover step would not pick the request up: run another
    ? runningScan.then(() => scan.coversRequested && runLibraryScan())
    : runLibraryScan();
  run.catch(err => console.error('[cumu] Cover scan error:', err.message));
}

// Live check of a music folder for the settings page (nothing is changed)
router.post('/music-path/check', requireAdmin, async (req, res) => {
  try {
    res.json(await inspectMusicPath(req.body?.path));
  } catch (err) {
    res.status(500).json({ status: 'error', message: 'Prüfung fehlgeschlagen: ' + err.message });
  }
});

router.put('/config', requireAdmin, async (req, res) => {
  const {
    musicPath, maxStorageGb, port, host, enablePodcasts,
    enablePublicPodcasts, podcastApiSource, podcastIndexKey,
    podcastIndexSecret, customPodcastFeeds,
    autoLookupEnabled, mistralApiKey, enableAiCorrection, aiModel,
    coverPath, coverAutoEnabled, coverOnlineEnabled, fanartApiKey, acoustidApiKey
  } = req.body;

  if (coverPath !== undefined) {
    const current = covers.getCoverPath();
    const wanted  = String(coverPath || '').trim() || covers.getDefaultCoverPath();
    if (path.resolve(wanted) !== path.resolve(current)) {
      const error = await setCoverPath(wanted);
      if (error) return res.status(400).json({ error: 'Cover-Ordner: ' + error });
    }
  }
  if (coverAutoEnabled !== undefined) setConfig('coverAutoEnabled', !!coverAutoEnabled);
  if (coverOnlineEnabled !== undefined) setConfig('coverOnlineEnabled', !!coverOnlineEnabled);

  if (musicPath !== undefined) {
    const pathCheck = await validateMusicPath(musicPath);
    if (!pathCheck.ok) {
      return res.status(400).json({ error: pathCheck.error });
    }
    setConfig('musicPath', pathCheck.path);
    setConfig('musicPathChosen', true);
  }
  if (maxStorageGb !== undefined) setConfig('maxStorageGb', maxStorageGb);
  if (port !== undefined) setConfig('port', port);
  if (host !== undefined) setConfig('host', host);
  if (enablePodcasts !== undefined) setConfig('enablePodcasts', !!enablePodcasts);
  
  if (enablePublicPodcasts !== undefined) setConfig('enablePublicPodcasts', !!enablePublicPodcasts);
  if (podcastApiSource !== undefined) setConfig('podcastApiSource', podcastApiSource);
  if (podcastIndexKey !== undefined) setConfig('podcastIndexKey', podcastIndexKey);
  if (podcastIndexSecret !== undefined) setConfig('podcastIndexSecret', podcastIndexSecret);
  if (customPodcastFeeds !== undefined) setConfig('customPodcastFeeds', customPodcastFeeds);

  if (autoLookupEnabled !== undefined) setConfig('autoLookupEnabled', !!autoLookupEnabled);
  if (mistralApiKey !== undefined) setConfig('mistralApiKey', mistralApiKey);
  if (enableAiCorrection !== undefined) setConfig('enableAiCorrection', !!enableAiCorrection);
  if (aiModel !== undefined) setConfig('aiModel', aiModel);
  if (acoustidApiKey !== undefined) {
    setConfig('acoustidApiKey', String(acoustidApiKey || '').trim());
    matching.resetKeyState();
  }
  if (fanartApiKey !== undefined) {
    const changed = String(fanartApiKey || '').trim() !== String(getConfig().fanartApiKey || '').trim();
    setConfig('fanartApiKey', String(fanartApiKey || '').trim());
    // New key: artists that failed or were never looked up get a fresh try
    if (changed && artistArt.isEnabled()) artistArt.retryAll(getDB());
  }

  log('info', 'admin', 'Server config updated');
  res.json({ ok: true });
});

// ── ARTIST PICTURES (fanart.tv) ──────────────────────────────────────────────

router.get('/artists/art/status', requireAdmin, (req, res) => {
  res.json(artistArt.status(getDB()));
});

// Looks up missing artist pictures now. retry: also artists without result before
router.post('/artists/art/scan', requireAdmin, (req, res) => {
  if (!artistArt.isEnabled()) return res.status(400).json({ error: 'Zuerst einen fanart.tv API-Key eintragen' });
  if (req.body?.retry) artistArt.retryAll(getDB());
  else artistArt.start(getDB());
  res.json(artistArt.status(getDB()));
});

router.post('/fanart/test', requireAdmin, async (req, res) => {
  const key = req.body?.apiKey !== undefined ? req.body.apiKey : getConfig().fanartApiKey;
  res.json(await artistArt.testKey(key));
});

// ── ALBUM COVERS ──────────────────────────────────────────────────────────────

router.post('/cover-path/check', requireAdmin, async (req, res) => {
  try {
    res.json(await inspectCoverPath(req.body?.path, coverPathOpts()));
  } catch (err) {
    res.status(500).json({ status: 'error', message: 'Prüfung fehlgeschlagen: ' + err.message });
  }
});

function coverStatus() {
  const cfg = getConfig();
  return {
    ...covers.coverCounts(getDB()),
    coverPath:        covers.getCoverPath(),
    coverPathDefault: covers.getDefaultCoverPath(),
    autoEnabled:      covers.isCoverAutoEnabled(),
    onlineEnabled:    covers.isCoverOnlineEnabled(),
    announcement:     cfg.coverAnnouncement === 'pending',
    pausedUntil:      scan.coverBackoffUntil > Date.now() ? scan.coverBackoffUntil : null,
  };
}

router.get('/covers/status', requireAdmin, (req, res) => {
  res.json(coverStatus());
});

// One-time notice: closed without changing anything
router.post('/covers/announcement/dismiss', requireAdmin, (req, res) => {
  setConfig('coverAnnouncement', 'done');
  res.json(coverStatus());
});

// One-time notice: cover folder chosen, covers switched on, scan started
router.post('/covers/setup', requireAdmin, async (req, res) => {
  const error = await setCoverPath(req.body?.coverPath);
  if (error) return res.status(400).json({ error });
  setConfig('coverAutoEnabled', true);
  if (req.body?.onlineEnabled !== undefined) setConfig('coverOnlineEnabled', !!req.body.onlineEnabled);
  setConfig('coverAnnouncement', 'done');
  log('info', 'admin', `Album covers switched on (folder ${covers.getCoverPath()})`);
  startCoverScan();
  res.json(coverStatus());
});

// Adds missing covers now. retry: also albums searched before without result
router.post('/covers/scan', requireAdmin, (req, res) => {
  if (req.body?.retry) {
    getDB().prepare("UPDATE albums SET cover_status = NULL WHERE cover IS NULL AND cover_status IN ('none', 'error')").run();
  }
  startCoverScan();
  res.json({ ...coverStatus(), scan: getScanStatus() });
});

// Searches the cover of one album right away (online even if switched off:
// the admin asked for it)
router.post('/albums/:id/cover/fetch', requireAdmin, async (req, res) => {
  const db = getDB();
  const album = covers.albumWithArtist(db, req.params.id);
  if (!album) return res.status(404).json({ error: 'Album not found' });
  if (album.cover) return res.json({ ok: true, status: 'kept', album });
  try {
    const status = await covers.updateAlbumCover(db, album, { findSongFile, online: true });
    res.json({ ok: status !== 'none', status, album: covers.albumWithArtist(db, album.id) });
  } catch (err) {
    res.status(502).json({ ok: false, error: 'Cover-Suche fehlgeschlagen: ' + err.message });
  }
});

// Removes a (wrong) cover. The album is not searched again automatically.
router.delete('/albums/:id/cover', requireAdmin, (req, res) => {
  const db = getDB();
  const album = db.prepare('SELECT * FROM albums WHERE id = ?').get(req.params.id);
  if (!album) return res.status(404).json({ error: 'Album not found' });
  db.prepare("UPDATE albums SET cover = NULL, cover_status = 'removed' WHERE id = ?").run(album.id);
  db.prepare('UPDATE songs SET cover = NULL WHERE album_id = ? AND cover = ?').run(album.id, album.cover);
  covers.deleteCoverIfUnused(db, album.cover);
  res.json({ ok: true });
});

// ── AUTOMATIC CORRECTION ──────────────────────────────────────────────────────
// Database-only cleanup, on every start and once a day: merges duplicate
// albums (same artist and title, or split off by a collaboration credit like
// "A x B") and duplicate songs. No files are read and nothing is looked up
// online, so it takes seconds even for large libraries. It never runs while a
// scan or an upload is changing the library; it is retried afterwards.

const CORRECTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
const CORRECTION_RETRY_MS    = 10 * 60 * 1000;
let correctionTimer = null;
let nextCorrectionAt = null;

function runLibraryCorrection(trigger = 'daily') {
  if (runningScan || activeUploads > 0 || rematch.isApplying()) return { postponed: true };
  // Albums split by collaborations are only merged once the database was
  // backed up before the first run of these rules (see server.js)
  const result = dedupeLibrary(getDB(), findSongFile, { splitAlbums: getConfig().albumMergeBackup === 2 });
  // Merged albums keep their audiobook flag in line with their chapters
  try { require('../services/audiobooks').syncAudiobookFlags(getDB()); } catch (_) {}
  const entry = { at: Date.now(), trigger, albums: result.albums, songs: result.songs };
  setConfig('lastLibraryCorrection', entry);
  if (result.albums || result.songs) {
    log('info', 'admin', `Automatische Korrektur: ${result.albums} doppelte Alben und ${result.songs} doppelte Lieder zusammengeführt`);
  }
  return entry;
}

function scheduleLibraryCorrection(delayMs = CORRECTION_INTERVAL_MS) {
  clearTimeout(correctionTimer);
  nextCorrectionAt = Date.now() + delayMs;
  correctionTimer = setTimeout(() => {
    let result;
    try {
      result = runLibraryCorrection('daily');
    } catch (err) {
      console.error('[cumu] Automatic correction error:', err.message);
    }
    scheduleLibraryCorrection(result?.postponed ? CORRECTION_RETRY_MS : CORRECTION_INTERVAL_MS);
  }, delayMs);
  correctionTimer.unref?.();
}

router.get('/correction', requireAdmin, (req, res) => {
  res.json({ last: getConfig().lastLibraryCorrection || null, nextAt: nextCorrectionAt });
});

router.post('/correction/run', requireAdmin, (req, res) => {
  try {
    const result = runLibraryCorrection('manual');
    if (result.postponed) return res.status(409).json({ error: 'Gerade läuft ein Scan oder Upload. Die Korrektur läuft danach automatisch.' });
    res.json({ last: result, nextAt: nextCorrectionAt });
  } catch (err) {
    res.status(500).json({ error: 'Korrektur fehlgeschlagen: ' + err.message });
  }
});

// ── AGENTS & AUTO-LOOKUP ROUTES ───────────────────────────────────────────────

router.post('/agents/test', requireAdmin, async (req, res) => {
  const { apiKey, model } = req.body;
  const keyToTest = apiKey || getConfig().mistralApiKey;
  const modelToTest = model || getConfig().aiModel || 'mistral-small-latest';

  const result = await testMistralKey(keyToTest, modelToTest);
  res.json(result);
});

// ── SONG RECOGNITION ──────────────────────────────────────────────────────────

const REVIEW_SQL = `
  FROM songs s JOIN song_matches m ON m.song_id = s.id AND m.applied = 1
  WHERE s.lookup_status IN ('review', 'unmatched') AND COALESCE(s.is_user_edited, 0) = 0 AND COALESCE(s.is_audiobook, 0) = 0`;

router.get('/matching/status', requireAdmin, (req, res) => {
  res.json({
    keySet: !!acoustid.getKey(), tool: acoustid.fingerprintTool(), soundEnabled: acoustid.isEnabled(),
    review: getDB().prepare(`SELECT COUNT(*) AS c ${REVIEW_SQL}`).get().c,
    rematch: rematch.status(),
  });
});

router.post('/acoustid/test', requireAdmin, async (req, res) => {
  res.json(await acoustid.testKey(req.body?.apiKey !== undefined ? req.body.apiKey : acoustid.getKey()));
});

// Songs cumu is not sure about, with suggestions
router.get('/matching/review', requireAdmin, (req, res) => {
  const db = getDB();
  const rows = db.prepare(`
    SELECT s.id, s.title, s.album_id, s.artist_id, s.artist_credit, s.duration, s.original_name, s.filename, m.reason, m.suggestions,
      (SELECT name FROM artists WHERE id = s.artist_id) AS artist_name, (SELECT title FROM albums WHERE id = s.album_id) AS album_title
    ${REVIEW_SQL} ORDER BY (m.suggestions = '[]'), s.created_at DESC LIMIT 200
  `).all();
  res.json({
    total: db.prepare(`SELECT COUNT(*) AS c ${REVIEW_SQL}`).get().c,
    songs: rows.map(r => ({ ...r, suggestions: JSON.parse(r.suggestions || '[]') })),
  });
});

// Body: { recordingId } takes that recording, { keep: true } leaves the song as it is
router.post('/matching/review/:id', requireAdmin, async (req, res) => {
  try {
    if (req.body?.keep) {
      getDB().prepare("UPDATE songs SET is_user_edited = 1, lookup_status = 'skipped' WHERE id = ?").run(req.params.id);
      return res.json({ ok: true });
    }
    const result = await chooseRecording(req.params.id, req.body?.recordingId);
    res.status(result.ok ? 200 : 400).json(result);
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

// The whole library again: look (preview) -> apply or discard
router.post('/rematch/start', requireAdmin, async (req, res) => res.json(await rematch.start(router.isBusy)));
router.get('/rematch/preview', requireAdmin, (req, res) => res.json(rematch.preview()));
router.post('/rematch/discard', requireAdmin, (req, res) => res.json(rematch.discard()));
router.post('/rematch/apply', requireAdmin, async (req, res) => {
  if (runningScan || activeUploads > 0) return res.status(409).json({ error: 'Gerade läuft ein Scan oder Upload. Bitte danach noch einmal versuchen.' });
  try {
    const result = await rematch.apply(Array.isArray(req.body?.exclude) ? req.body.exclude : []);
    if (!result.ok) return res.status(409).json(result);
    try { runLibraryCorrection('rematch'); } catch (err) { console.error('[cumu] Automatic correction error:', err.message); }
    try { artistArt.start(getDB()); } catch (err) { console.error('[cumu] Artist pictures error:', err.message); }
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'Übernehmen fehlgeschlagen, es wurde nichts geändert: ' + err.message });
  }
});

router.post('/songs/:id/lookup', requireAdmin, async (req, res) => {
  try {
    res.json(await processSongLookup(req.params.id));
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});


/**
 * Ask Watchtower (HTTP API, see docker-compose.yml) to pull and apply the
 * latest image right now. The call only returns once Watchtower is done, and
 * Watchtower replaces this container while updating — so a request that is
 * still open after a few seconds means the update is running.
 */
function triggerWatchtowerUpdate() {
  const base  = process.env.WATCHTOWER_URL || 'http://watchtower:8080';
  const token = process.env.WATCHTOWER_HTTP_API_TOKEN;
  const notConfigured = {
    started: false,
    message: 'Sofort-Update nicht verfügbar: Watchtower-HTTP-API ist nicht eingerichtet (siehe docker-compose.yml). Watchtower aktualisiert automatisch innerhalb von ca. 5 Minuten.',
  };
  if (!token) return Promise.resolve({ ...notConfigured, detail: 'WATCHTOWER_HTTP_API_TOKEN not set' });

  let url;
  try { url = new URL('/v1/update', base); } catch { return Promise.resolve({ ...notConfigured, detail: `invalid WATCHTOWER_URL ${base}` }); }
  const client = url.protocol === 'https:' ? require('https') : require('http');

  return new Promise(resolve => {
    let settled = false;
    const done = r => { if (!settled) { settled = true; resolve(r); } };

    const req = client.request(url, { method: 'POST', headers: { Authorization: `Bearer ${token}` } }, response => {
      response.resume();
      if (response.statusCode === 200) {
        // Still alive after Watchtower finished → there was no newer image
        done({ started: false, detail: 'already up to date', message: 'Watchtower hat nach Updates gesucht: cumu ist bereits auf dem neuesten Stand.' });
      } else {
        done({ ...notConfigured, detail: `HTTP ${response.statusCode}`, message: `Watchtower hat das Update abgelehnt (HTTP ${response.statusCode}). Prüfe WATCHTOWER_HTTP_API_TOKEN.` });
      }
    });
    req.on('error', err => done({ ...notConfigured, detail: err.message }));
    setTimeout(() => done({ started: true, detail: 'update running', message: 'Update läuft: Watchtower lädt das neue Image und startet cumu gleich neu.' }), 4000);
    req.end();
  });
}

// POST /admin/update — trigger system update
router.post('/update', requireAdmin, async (req, res) => {
  const isDocker = fs.existsSync('/.dockerenv');
  const pkgVersion = require('../../package.json').version;

  // Updates follow published releases only (not every push to main)
  let latestCommit = 'unknown';
  try {
    const http = require('https');
    const options = {
      hostname: 'api.github.com',
      path: '/repos/Wolfiku/cumu/releases/latest',
      headers: { 'User-Agent': 'cumu-server', Accept: 'application/vnd.github+json' }
    };
    await new Promise((resolve) => {
      http.get(options, (response) => {
        let body = '';
        response.on('data', chunk => body += chunk);
        response.on('end', () => {
          try {
            const data = JSON.parse(body);
            if (data.tag_name) latestCommit = data.tag_name;
          } catch {}
          resolve();
        });
      }).on('error', resolve).setTimeout(5000, function () { this.destroy(); });
    });
  } catch {}

  if (isDocker) {
    const result = await triggerWatchtowerUpdate();
    log(result.started ? 'info' : 'warn', 'admin', `Watchtower update: ${result.detail}`);
    return res.json({
      ok: true,
      isDocker: true,
      started: result.started,
      currentVersion: pkgVersion,
      latestCommit,
      message: result.message,
    });
  }

  // Bare metal / systemd environment
  const updateScript = '/usr/local/bin/cumu-update';
  if (fs.existsSync(updateScript)) {
    const { exec } = require('child_process');
    // The script stops this service when it applies an update; an exit with an
    // error within the first seconds means it never got that far (e.g. not root).
    const early = await new Promise(resolve => {
      exec(`${updateScript} --silent`, (err, stdout, stderr) => {
        const msg = (stderr || err?.message || '').replace(/\x1b\[[0-9;]*m/g, '').trim();
        if (err) log('error', 'admin', `Update process failed: ${msg}`);
        resolve(err ? { error: msg } : { upToDate: true });
      });
      setTimeout(() => resolve(null), 3000);
    });
    if (early?.upToDate) {
      return res.json({
        ok: true,
        isDocker: false,
        started: false,
        currentVersion: pkgVersion,
        latestCommit,
        message: 'cumu ist bereits auf dem neuesten Stand.',
      });
    }
    if (early?.error) {
      return res.json({
        ok: false,
        isDocker: false,
        started: false,
        currentVersion: pkgVersion,
        latestCommit,
        message: `Update fehlgeschlagen: ${early.error}. Führe "sudo cumu-update" auf dem Server aus.`,
      });
    }
    log('info', 'admin', 'Triggered cumu-update background process');
    return res.json({
      ok: true,
      isDocker: false,
      started: true,
      currentVersion: pkgVersion,
      latestCommit,
      message: 'Update gestartet! Der Server aktualisiert sich im Hintergrund und startet gleich neu.'
    });
  }

  res.json({
    ok: true,
    isDocker: false,
    currentVersion: pkgVersion,
    latestCommit,
    message: 'Kein Update-Skript gefunden. Bitte führe "curl -fsSL https://raw.githubusercontent.com/Wolfiku/cumu/main/scripts/install.sh | bash" aus.'
  });
});

// Installations without Docker update with /usr/local/bin/cumu-update. Copies
// installed before updates followed releases don't replace themselves and
// would keep installing every push to main.
function isUpdaterOutdated() {
  const updater = '/usr/local/bin/cumu-update';
  try {
    if (fs.existsSync('/.dockerenv') || !fs.existsSync(updater)) return false;
    return !fs.readFileSync(updater, 'utf8').includes('releases/latest');
  } catch {
    return false;
  }
}

router.get('/stats', requireAdmin, (req, res) => {
  const db = getDB();
  const cfg = getConfig();
  const songs     = db.prepare('SELECT COUNT(*) as c FROM songs').get();
  const albums    = db.prepare('SELECT COUNT(*) as c FROM albums').get();
  const artists   = db.prepare('SELECT COUNT(*) as c FROM artists').get();
  const users     = db.prepare('SELECT COUNT(*) as c FROM users').get();
  const totalSize = db.prepare('SELECT SUM(file_size) as s FROM songs').get();
  res.json({
    songs: songs.c, albums: albums.c, artists: artists.c, users: users.c,
    storageUsedBytes: totalSize.s || 0,
    maxStorageGb: cfg.maxStorageGb || 50,
    version: require('../../package.json').version,
    updaterOutdated: isUpdaterOutdated(),
  });
});

router.get('/logs', requireAdmin, (req, res) => {
  const db   = getDB();
  const limit = Math.min(parseInt(req.query.limit) || 100, 500);
  const rows  = db.prepare('SELECT * FROM system_logs ORDER BY timestamp DESC LIMIT ?').all(limit);
  res.json(rows);
});

// ── OAUTH CLIENT MANAGEMENT ───────────────────────────────────────────────────

router.get('/oauth/clients', requireAdmin, (req, res) => {
  const db = getDB();
  const clients = db.prepare('SELECT id, client_id, name, redirect_uris, scopes, is_active, created_at FROM oauth_clients ORDER BY created_at DESC').all();
  res.json(clients.map(c => ({
    ...c,
    redirect_uris: (() => { try { return JSON.parse(c.redirect_uris); } catch { return []; } })(),
  })));
});

router.post('/oauth/clients', requireAdmin, async (req, res) => {
  const { name, redirect_uris, scopes } = req.body;
  if (!name) return res.status(400).json({ error: 'name required' });

  const db = getDB();
  const clientId     = 'cumu-' + uuidv4().slice(0, 8);
  const clientSecret = uuidv4().replace(/-/g, '') + uuidv4().replace(/-/g, '');
  const secretHash   = await bcrypt.hash(clientSecret, 10);
  const id           = uuidv4();

  db.prepare(`
    INSERT INTO oauth_clients (id, client_id, client_secret_hash, name, redirect_uris, scopes)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, clientId, secretHash, name, JSON.stringify(redirect_uris || []), scopes || 'read');

  log('info', 'admin', `OAuth client registered: ${name} (${clientId})`);

  // Return secret only once
  res.json({ id, clientId, clientSecret, name, redirect_uris: redirect_uris || [], scopes: scopes || 'read' });
});

router.delete('/oauth/clients/:id', requireAdmin, (req, res) => {
  const db = getDB();
  db.prepare('UPDATE oauth_clients SET is_active = 0 WHERE id = ?').run(req.params.id);
  db.prepare('UPDATE oauth_tokens SET revoked = 1 WHERE client_id = (SELECT client_id FROM oauth_clients WHERE id = ?)').run(req.params.id);
  log('info', 'admin', `OAuth client deactivated: ${req.params.id}`);
  res.json({ success: true });
});

// ── LIBRARY — ONE-TIME REPAIR OF MERGED ALBUMS ───────────────────────────────
// Older versions reused any album with a matching title, so albums of different
// artists that share a name ("Greatest Hits") could be merged into one. This
// splits them again, but only where the files prove they belong apart:
//   - songs carry different album artist tags, or
//   - songs without an album artist tag sit in different folders.
// Songs in one folder without album artist tag stay together, and a folder with
// several artists marks the whole album as a compilation that is not touched.
// Albums with unreadable files or manually edited songs are left untouched.

async function repairMergedAlbums() {
  const cfg = getConfig();
  if (cfg.mergedAlbumsRepaired === true || cfg.mergedAlbumsRepaired === 'true') return { split: 0 };

  const db = getDB();
  const mixed = db.prepare(`
    SELECT album_id FROM songs
    WHERE album_id IS NOT NULL
    GROUP BY album_id
    HAVING COUNT(DISTINCT COALESCE(artist_id, '')) > 1
  `).all();

  let split = 0;
  for (const { album_id } of mixed) {
    try {
      const album = db.prepare('SELECT * FROM albums WHERE id = ?').get(album_id);
      if (!album) continue;
      const songs = db.prepare('SELECT id, filename, artist_id, is_user_edited FROM songs WHERE album_id = ?').all(album_id);
      if (songs.some(song => song.is_user_edited)) continue;

      const groups = new Map();
      let unreadable = false;
      for (const song of songs) {
        const filePath = findSongFile(song.filename);
        const meta = filePath ? await extractMeta(filePath) : null;
        if (!meta || meta.unreadable) { unreadable = true; break; }
        const key = meta.albumArtistTag
          ? `tag:${meta.albumArtistTag.trim().toLowerCase()}`
          : `dir:${path.posix.dirname(song.filename)}`;
        if (!groups.has(key)) groups.set(key, { tag: meta.albumArtistTag, songs: [] });
        groups.get(key).songs.push(song);
      }
      if (unreadable || groups.size < 2) continue;
      // A folder holding several artists without album artist tag is a
      // compilation (possibly split into CD1/CD2 folders): leave the album alone
      const isCompilationFolder = (group) => !group.tag && new Set(group.songs.map(song => song.artist_id || null)).size > 1;
      if ([...groups.values()].some(isCompilationFolder)) continue;

      db.transaction(() => {
        let albumKept = false;
        for (const group of groups.values()) {
          const artistId = group.tag ? getOrCreateArtist(db, group.tag) : (group.songs[0].artist_id || null);

          if (!albumKept && (artistId || null) === (album.artist_id || null)) {
            albumKept = true;
            continue;
          }
          let target = db.prepare('SELECT id FROM albums WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND artist_id IS ? AND id != ?')
            .get(album.title, artistId || null, album.id);
          if (!target) {
            target = { id: uuidv4() };
            db.prepare('INSERT INTO albums (id, title, artist_id, year, genre, cover, is_audiobook) VALUES (?, ?, ?, ?, ?, ?, ?)')
              .run(target.id, album.title, artistId || null, album.year, album.genre, album.cover, album.is_audiobook || 0);
          }
          const moveSong = db.prepare('UPDATE songs SET album_id = ? WHERE id = ?');
          for (const song of group.songs) moveSong.run(target.id, song.id);
        }
      })();
      split++;
    } catch (err) {
      console.error(`[cumu] Album repair skipped album ${album_id}:`, err.message);
    }
  }

  cleanupOrphanedAlbums(db);
  setConfig('mergedAlbumsRepaired', 'true');
  if (split > 0) log('info', 'admin', `Split ${split} album(s) that mixed songs of different artists`);
  return { split };
}

router.runLibraryScan = runLibraryScan;
router.checkLibrary  = checkLibrary;
router.getScanPath   = getScanPath;
router.repairMergedAlbums = repairMergedAlbums;
router.runLibraryCorrection = runLibraryCorrection;
router.scheduleLibraryCorrection = scheduleLibraryCorrection;
router.findSongFile  = findSongFile;
router.isBusy        = () => !!runningScan || activeUploads > 0 || rematch.isApplying();
router.handleUpload   = handleUpload;
router.processUpload   = processUpload;

module.exports = router;
