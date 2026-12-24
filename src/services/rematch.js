/**
 * src/services/rematch.js
 * Recognizes the whole library again: first only looking (this can take
 * hours, survives restarts and does not get in the way), then a preview, and
 * only when the admin confirms it, everything is written after a backup.
 */

'use strict';

const { getDB, getConfig, setConfig, log, backupDatabase } = require('../db');
const { recognizeSong, applyMatches, previewMatches } = require('./autoLookup');

const PAUSE_AFTER_FAILURES = 3;
const PAUSE_MS = 5 * 60 * 1000;

let running = null; // promise of the current run
let applying = false;
let pausedUntil = 0;
let lastError = null;
let cancelled = false;

// config 'rematch': { state: 'running' | 'ready' | 'done', startedAt, ... }
const load = () => getConfig().rematch || { state: 'idle' };

const CANDIDATES = 'FROM songs s WHERE COALESCE(s.is_user_edited, 0) = 0 AND COALESCE(s.is_audiobook, 0) = 0';
const OPEN = `${CANDIDATES} AND s.created_at <= ? AND NOT EXISTS (SELECT 1 FROM song_matches m WHERE m.song_id = s.id AND m.updated_at >= ?)`;

function foundIds(db, job) {
  return db.prepare(`SELECT s.id ${CANDIDATES} AND EXISTS (SELECT 1 FROM song_matches m WHERE m.song_id = s.id AND m.applied = 0 AND m.updated_at >= ?)`).all(job.startedAt).map(r => r.id);
}

const sleep = ms => new Promise(res => { setTimeout(res, ms).unref?.(); });

async function run(isBusy) {
  cancelled = false;
  const db = getDB();
  const job = load();
  const skipped = new Set();
  let failures = 0;
  try {
    await sleep(1100); // matches count from the second after the start
    while (!cancelled) {
      // New songs come first
      if (isBusy()) { await sleep(3000); continue; }
      const next = db.prepare(`SELECT s.id ${OPEN} ORDER BY s.created_at`).all(job.startedAt, job.startedAt).find(r => !skipped.has(r.id));
      if (!next) break;
      try {
        await recognizeSong(next.id);
        failures = 0;
        lastError = null;
      } catch (err) {
        lastError = err.message;
        console.error(`[cumu] Rematch error for ${next.id}:`, err.message);
        if (++failures < PAUSE_AFTER_FAILURES) continue; // same song again
        failures = 0;
        if (/nicht erreichbar|not reachable/.test(err.message)) {
          pausedUntil = Date.now() + PAUSE_MS;
          while (Date.now() < pausedUntil && !cancelled) await sleep(2000);
          pausedUntil = 0;
        } else {
          skipped.add(next.id);
        }
      }
    }
    if (!cancelled) setConfig('rematch', { ...job, state: 'ready' });
  } finally {
    running = null;
  }
}

function launch(isBusy) {
  running = run(isBusy).catch(err => { lastError = err.message; console.error('[cumu] Rematch error:', err.message); });
}

async function start(isBusy) {
  if (running && cancelled) await running; // the last run is just stopping
  if (running || applying) return status();
  // Seconds, like updated_at. Matches from before don't belong to this run.
  setConfig('rematch', { state: 'running', startedAt: Math.floor(Date.now() / 1000) + 1 });
  launch(isBusy);
  log('info', 'metadata', 'Neue Zuordnung der Bibliothek gestartet (nur Vorschau)');
  return status();
}

/** Continues a run that was interrupted by a restart. */
function resume(isBusy) {
  if (load().state === 'running' && !running) launch(isBusy);
}

function status() {
  const db = getDB();
  const job = load();
  const out = { state: applying ? 'applying' : job.state, pausedUntil: pausedUntil || null, lastError, backup: job.backup || null, applied: job.applied || 0 };
  if (job.state === 'running' || job.state === 'ready') {
    out.total = db.prepare(`SELECT COUNT(*) AS c ${CANDIDATES} AND s.created_at <= ?`).get(job.startedAt).c;
    out.done = out.total - db.prepare(`SELECT COUNT(*) AS c ${OPEN}`).get(job.startedAt, job.startedAt).c;
  }
  return out;
}

function preview() {
  const db = getDB();
  const job = load();
  if (job.state !== 'ready') return { changes: [], counts: null };
  const all = previewMatches(foundIds(db, job));
  const count = s => all.filter(x => x.status === s).length;
  return {
    counts: { total: all.length, matched: count('matched'), review: count('review'), unmatched: count('unmatched'), changed: all.filter(x => x.changed).length },
    changes: all.filter(x => x.changed),
  };
}

/** Writes the result. exclude: ids of songs that stay as they are. */
async function apply(exclude = []) {
  const db = getDB();
  const job = load();
  if (job.state !== 'ready' || applying) return { ok: false, error: 'Es gibt keine fertige Vorschau' };
  applying = true;
  try {
    const backup = await backupDatabase('before-rematch');
    const skip = new Set(exclude);
    const ids = foundIds(db, job).filter(id => !skip.has(id));
    applyMatches(ids);
    db.prepare('DELETE FROM song_matches WHERE applied = 0').run();
    setConfig('rematch', { state: 'done', applied: ids.length, backup });
    log('info', 'metadata', `Neue Zuordnung für ${ids.length} Lieder übernommen. Backup: ${backup}`);
    return { ok: true, applied: ids.length, backup };
  } finally {
    applying = false;
  }
}

/** Stops the run or throws the preview away. The library stays as it is. */
function discard() {
  if (applying) return status();
  cancelled = true;
  getDB().prepare('DELETE FROM song_matches WHERE applied = 0').run();
  setConfig('rematch', { state: 'idle' });
  return status();
}

module.exports = { start, resume, status, preview, apply, discard, isApplying: () => applying };
