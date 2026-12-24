/**
 * src/services/acoustid.js
 * Recognizes a song by its sound: Chromaprint computes a fingerprint of the
 * file on this server (fpcalc, or an ffmpeg built with chromaprint), AcoustID
 * names the MusicBrainz recordings with that fingerprint. Only the
 * fingerprint and the length are sent, never the audio.
 *
 * Needs an AcoustID *application* key (acoustid.org/new-application), from the
 * admin settings or ACOUSTID_API_KEY. A user key (acoustid.org/api-key) is
 * only for submitting and is refused for lookups.
 */

'use strict';

const http = require('http');
const https = require('https');
const { execFile, spawnSync } = require('child_process');
const { getConfig } = require('../db');

const LOOKUP_URL = process.env.ACOUSTID_URL || 'https://api.acoustid.org/v2/lookup';
const REQUEST_GAP_MS = 350; // AcoustID allows about 3 requests per second
const FINGERPRINT_SECONDS = 120;
const FINGERPRINT_TIMEOUT_MS = 60000;
const RETRY_DELAYS_MS = [2000, 6000];

class KeyError extends Error {}

function getKey() {
  return String(getConfig().acoustidApiKey || process.env.ACOUSTID_API_KEY || '').trim();
}

// ── Fingerprint ──────────────────────────────────────────────────────────────

let tool; // 'fpcalc' | 'ffmpeg' | null, undefined = not checked yet
function fingerprintTool() {
  if (tool === undefined) {
    const run = (cmd, args) => { try { return spawnSync(cmd, args, { encoding: 'utf8', timeout: 10000 }); } catch { return {}; } };
    if (run('fpcalc', ['-version']).status === 0) tool = 'fpcalc';
    else tool = /\bchromaprint\b/.test(run('ffmpeg', ['-hide_banner', '-muxers']).stdout || '') ? 'ffmpeg' : null;
  }
  return tool;
}

/** True when songs can be recognized by sound (key and tool are there). */
function isEnabled() {
  return !!getKey() && !!fingerprintTool();
}

/** The file's fingerprint, or null when it can't be computed. */
function fingerprint(file) {
  const args = fingerprintTool() === 'fpcalc'
    ? ['-json', '-length', String(FINGERPRINT_SECONDS), file]
    : ['-v', 'error', '-t', String(FINGERPRINT_SECONDS), '-i', file, '-vn', '-f', 'chromaprint', '-fp_format', 'base64', '-'];
  return new Promise(resolve => {
    if (!fingerprintTool()) return resolve(null);
    execFile(fingerprintTool(), args, { timeout: FINGERPRINT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      // fpcalc reports a damaged end of file as an error but still prints the result
      let print = null;
      if (tool === 'fpcalc') { try { print = JSON.parse(stdout).fingerprint; } catch {} } else if (!err) print = String(stdout).trim();
      resolve(print || null);
    });
  });
}

// ── Lookup ───────────────────────────────────────────────────────────────────

let lastRequest = 0;
let queue = Promise.resolve();
function waitForTurn() {
  const turn = queue.then(async () => {
    const wait = lastRequest + REQUEST_GAP_MS - Date.now();
    if (wait > 0) await new Promise(res => setTimeout(res, wait));
    lastRequest = Date.now();
  });
  queue = turn.catch(() => {});
  return turn;
}

function post(params) {
  const body = new URLSearchParams(params).toString();
  return new Promise((resolve, reject) => {
    const url = new URL(LOOKUP_URL);
    const req = (url.protocol === 'http:' ? http : https).request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'cumu ( https://github.com/Wolfiku/cumu )' },
      timeout: 15000,
    }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, json });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

/** One request; throws KeyError for a refused key and Error when unreachable. */
async function request(params) {
  for (let attempt = 0; ; attempt++) {
    await waitForTurn();
    let failure;
    try {
      const { status, json } = await post(params);
      if (json?.status === 'ok') return json;
      if (json?.error?.code === 4) throw new KeyError('AcoustID lehnt den API-Key ab');
      if (json?.error && status < 500 && status !== 429) throw Object.assign(new Error(`AcoustID: ${json.error.message}`), { code: json.error.code, final: true });
      failure = `HTTP ${status}`;
    } catch (err) {
      if (err instanceof KeyError || err.final) throw err;
      failure = err.message;
    }
    if (attempt >= RETRY_DELAYS_MS.length) throw new Error(`AcoustID nicht erreichbar (${failure})`);
    await new Promise(res => setTimeout(res, RETRY_DELAYS_MS[attempt]));
  }
}

/**
 * Recordings that sound like the file, best first:
 * [{ id, title, credits: [{ name, mbid, join }], duration, score, sources }]
 * score: how well the sound matches (0..1); sources: how many people linked
 * this fingerprint to this recording (wrong links have few).
 */
async function lookup(print, durationSeconds) {
  let json;
  try {
    json = await request({
      client: getKey(), format: 'json', meta: 'recordings sources',
      duration: String(Math.round(durationSeconds)), fingerprint: print,
    });
  } catch (err) {
    if (err.code === 3) return []; // invalid fingerprint (e.g. silence)
    throw err;
  }
  const byId = new Map();
  for (const result of json.results || []) {
    for (const rec of result.recordings || []) {
      if (!rec.id || !rec.title || !rec.artists?.length) continue;
      const known = byId.get(rec.id);
      if (known) {
        known.score = Math.max(known.score, result.score);
        known.sources += rec.sources || 1;
        continue;
      }
      byId.set(rec.id, {
        id: rec.id, title: rec.title, duration: rec.duration || null,
        credits: rec.artists.map(a => ({ name: a.name, mbid: a.id, join: a.joinphrase || '' })),
        score: result.score, sources: rec.sources || 1,
      });
    }
  }
  return [...byId.values()].sort((a, b) => b.score - a.score || b.sources - a.sources);
}

/** Checks a key (admin "test" button). */
async function testKey(key = getKey()) {
  const client = String(key || '').trim();
  if (!client) return { ok: false, message: 'Kein AcoustID-Key angegeben' };
  try {
    await request({ client, format: 'json', trackid: '9ff43b6a-4f16-427c-93c2-92307ca505e0', meta: 'recordingids' });
  } catch (err) {
    if (err instanceof KeyError) {
      return { ok: false, message: 'AcoustID lehnt den Key ab. Es muss ein Anwendungs-Key sein (acoustid.org/new-application), nicht der persönliche Key deines Kontos.' };
    }
    if (!err.final) return { ok: false, message: err.message };
  }
  return fingerprintTool()
    ? { ok: true, message: 'AcoustID akzeptiert den Key' }
    : { ok: false, message: 'Der Key ist gültig, aber auf dem Server fehlt fpcalc (Paket chromaprint bzw. libchromaprint-tools)' };
}

module.exports = { isEnabled, getKey, fingerprintTool, fingerprint, lookup, testKey, KeyError };
