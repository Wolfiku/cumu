/**
 * src/services/artistArt.js
 * Artist pictures from fanart.tv.
 *
 * cumu looks up every artist once. As fanart.tv's terms ask, cumu's project
 * key is sent as api_key and the admin's personal key (admin setting
 * "fanartApiKey", optional but recommended) in addition as client_key.
 *
 *   1. the artist's MusicBrainz id, by name (stored in artists.mb_artist_id)
 *   2. fanart.tv's images for that id:
 *        artistthumb      → artists.image  (round artist picture)
 *        artistbackground → artists.banner (wide header of the artist page)
 * The images are downloaded once into the cover folder and served by cumu
 * itself (/stream/cover/<file>, immutable), like album covers: the apps never
 * contact fanart.tv, the key stays on the server and pictures work offline.
 * A picture that exists is never replaced.
 *
 * Artists without a result are looked up again after 30 days, failed lookups
 * after a day. Runs in the background, one artist at a time.
 */

'use strict';

const https = require('https');
const fs    = require('fs');
const path  = require('path');
const { getConfig, log } = require('../db');
const { searchArtist } = require('./musicbrainz');
const covers = require('./coverArt');

const USER_AGENT = 'cumu ( https://github.com/Wolfiku/cumu )';
const FANART_GAP_MS = 300;
const RECHECK_NONE_S = 30 * 24 * 3600;
const RECHECK_ERROR_S = 24 * 3600;
const MAX_ERRORS_IN_A_ROW = 3;

// cumu's project key from fanart.tv (meant to ship with the app). FANART_PROJECT_KEY
// replaces it; an empty value switches it off, then only a personal key works.
const DEFAULT_PROJECT_KEY = 'e12391a777ebb94332a85bce678c6c37';
const PROJECT_KEY = String(process.env.FANART_PROJECT_KEY ?? DEFAULT_PROJECT_KEY).trim();

function getFanartKey() {
  return String(getConfig().fanartApiKey || '').trim();
}

function isEnabled() {
  return !!(PROJECT_KEY || getFanartKey());
}

/** Query string with the keys as fanart.tv's terms ask for. */
function keyQuery(personal) {
  if (PROJECT_KEY) {
    return `api_key=${encodeURIComponent(PROJECT_KEY)}` + (personal ? `&client_key=${encodeURIComponent(personal)}` : '');
  }
  return `api_key=${encodeURIComponent(personal)}`;
}

// ── fanart.tv ────────────────────────────────────────────────────────────────

function getJson(urlStr) {
  return new Promise((resolve, reject) => {
    const req = https.get(urlStr, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, timeout: 15000 }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, body });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

class KeyError extends Error {}

/**
 * fanart.tv's images of an artist. Returns { thumb, background } (URLs or
 * null), null when fanart.tv has nothing; throws KeyError for a key fanart.tv
 * refuses and Error when it can't be reached.
 */
async function fetchFanart(mbid, key = getFanartKey()) {
  key = String(key || '').trim();
  const url = `https://webservice.fanart.tv/v3/music/${encodeURIComponent(mbid)}?${keyQuery(key)}`;
  const { status, body } = await getJson(url);
  if (status === 401 || status === 403) throw new KeyError('fanart.tv lehnt den API-Key ab');
  if (status === 404) return null;
  if (status !== 200 || !body) throw new Error(`fanart.tv HTTP ${status}`);
  const best = list => (Array.isArray(list) ? list : [])
    .filter(i => i && typeof i.url === 'string' && /^https:\/\//.test(i.url))
    .sort((a, b) => (Number(b.likes) || 0) - (Number(a.likes) || 0))[0]?.url || null;
  const thumb = best(body.artistthumb);
  const background = best(body.artistbackground);
  return thumb || background ? { thumb, background } : null;
}

/** Checks a key (admin "test" button) with a well-known artist. */
async function testKey(key) {
  if (!String(key || '').trim() && !PROJECT_KEY) return { ok: false, message: 'Kein API-Key angegeben' };
  try {
    // Radiohead: fanart.tv has images for it
    await fetchFanart('a74b1b7f-71a5-4011-9441-d0b5e4122711', String(key).trim());
    return { ok: true, message: String(key || '').trim() ? 'fanart.tv akzeptiert den Key' : 'fanart.tv erreichbar (cumu-Projekt-Key, ohne persönlichen Key)' };
  } catch (err) {
    return { ok: false, message: err instanceof KeyError ? 'fanart.tv lehnt den Key ab. Ist er richtig kopiert?' : `fanart.tv nicht erreichbar (${err.message})` };
  }
}

async function download(url) {
  const { status, type, body } = await covers.httpGet(url);
  if (status !== 200 || !body?.length || !String(type).startsWith('image/')) return null;
  return covers.saveCover(body, type);
}

// ── One artist ───────────────────────────────────────────────────────────────

const now = () => Math.floor(Date.now() / 1000);

/**
 * Looks up one artist and stores what was found. Returns the stored status.
 * Throws KeyError when the key is refused (nothing is stored then).
 */
async function updateArtistArt(db, artist) {
  const mark = status => db.prepare('UPDATE artists SET art_status = ?, art_checked_at = ? WHERE id = ?').run(status, now(), artist.id);
  try {
    let mbid = artist.mb_artist_id;
    if (!mbid) {
      mbid = await searchArtist(artist.name);
      if (!mbid) { mark('nomatch'); return 'nomatch'; }
      db.prepare('UPDATE artists SET mb_artist_id = ? WHERE id = ?').run(mbid, artist.id);
    }
    const art = await fetchFanart(mbid);
    if (!art) { mark('none'); return 'none'; }

    const current = db.prepare('SELECT image, banner FROM artists WHERE id = ?').get(artist.id) || {};
    const keepOrDrop = (column, file) => {
      if (!file) return;
      // Only fills an empty slot; a picture set meanwhile stays
      const changed = db.prepare(`UPDATE artists SET ${column} = ? WHERE id = ? AND ${column} IS NULL`).run(file, artist.id).changes;
      if (!changed) { try { fs.unlinkSync(path.join(covers.getCoverPath(), file)); } catch {} }
    };
    if (!current.image && art.thumb) keepOrDrop('image', await download(art.thumb));
    if (!current.banner && art.background) keepOrDrop('banner', await download(art.background));
    mark('found');
    return 'found';
  } catch (err) {
    if (err instanceof KeyError) throw err;
    mark('error');
    throw err;
  }
}

// ── Background queue ─────────────────────────────────────────────────────────

const state = {
  running: false,
  done: 0,
  found: 0,
  lastError: null,
  pausedUntil: 0,
};
const priority = []; // artist ids opened in an app: looked up first

function pendingSql() {
  return `
    SELECT ar.* FROM artists ar
    WHERE (ar.art_status IS NULL
        OR (ar.art_status IN ('none', 'nomatch') AND COALESCE(ar.art_checked_at, 0) < ?)
        OR (ar.art_status = 'error' AND COALESCE(ar.art_checked_at, 0) < ?))
      AND EXISTS (SELECT 1 FROM songs s WHERE s.artist_id = ar.id AND COALESCE(s.is_audiobook, 0) = 0)`;
}

function nextArtist(db) {
  const t = now();
  while (priority.length) {
    const id = priority.shift();
    const a = db.prepare(pendingSql() + ' AND ar.id = ?').get(t - RECHECK_NONE_S, t - RECHECK_ERROR_S, id);
    if (a) return a;
  }
  return db.prepare(pendingSql() + ' ORDER BY ar.art_status IS NOT NULL, ar.name LIMIT 1').get(t - RECHECK_NONE_S, t - RECHECK_ERROR_S);
}

/** Starts the background lookup if a key is set and it isn't running. */
function start(db) {
  if (state.running || !isEnabled() || Date.now() < state.pausedUntil) return;
  state.running = true;
  state.done = 0;
  state.found = 0;
  state.lastError = null;
  (async () => {
    let errorsInARow = 0;
    for (;;) {
      if (!isEnabled()) break;
      const artist = nextArtist(db);
      if (!artist) break;
      try {
        const status = await updateArtistArt(db, artist);
        state.done++;
        if (status === 'found') state.found++;
        errorsInARow = 0;
      } catch (err) {
        state.lastError = err.message;
        if (err instanceof KeyError) {
          log('warn', 'artists', `Künstlerbilder: ${err.message}`);
          break;
        }
        if (++errorsInARow >= MAX_ERRORS_IN_A_ROW) {
          // fanart.tv or MusicBrainz is down: try again in an hour
          state.pausedUntil = Date.now() + 3600 * 1000;
          log('warn', 'artists', `Künstlerbilder pausiert (${err.message})`);
          break;
        }
      }
      await new Promise(r => setTimeout(r, FANART_GAP_MS));
    }
    if (state.done) log('info', 'artists', `Künstlerbilder: ${state.found} von ${state.done} Künstlern gefunden`);
  })()
    .catch(err => { state.lastError = err.message; })
    .finally(() => { state.running = false; });
}

/** An artist page was opened: look this artist up soon if it has no pictures yet. */
function request(db, artist) {
  if (!artist || !isEnabled() || (artist.image && artist.banner)) return;
  if (!priority.includes(artist.id)) priority.push(artist.id);
  start(db);
}

/** Admin "search again": artists without pictures are looked up once more. */
function retryAll(db) {
  db.prepare("UPDATE artists SET art_status = NULL WHERE art_status IN ('none', 'nomatch', 'error') AND (image IS NULL OR banner IS NULL)").run();
  state.pausedUntil = 0;
  start(db);
}

function status(db) {
  const row = db.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN image IS NOT NULL THEN 1 ELSE 0 END) AS withImage,
      SUM(CASE WHEN banner IS NOT NULL THEN 1 ELSE 0 END) AS withBanner,
      SUM(CASE WHEN art_status IS NULL THEN 1 ELSE 0 END) AS pending
    FROM artists ar
    WHERE EXISTS (SELECT 1 FROM songs s WHERE s.artist_id = ar.id AND COALESCE(s.is_audiobook, 0) = 0)
  `).get();
  return {
    enabled: isEnabled(),
    running: state.running,
    total: row.total || 0,
    withImage: row.withImage || 0,
    withBanner: row.withBanner || 0,
    pending: row.pending || 0,
    lastError: state.lastError,
    pausedUntil: state.pausedUntil > Date.now() ? state.pausedUntil : null,
  };
}

module.exports = { isEnabled, testKey, start, request, retryAll, status, updateArtistArt };
