/**
 * src/services/autoLookup.js
 * Recognizes songs and writes the result into the library.
 *
 *   recognizeSong()  asks services/matching.js and stores the answer in
 *                    song_matches (the library stays as it is)
 *   applyMatches()   writes title, artists, genre and albums of recognized
 *                    songs. Albums are decided for whole groups at a time
 *                    (services/albumMatch.js).
 *
 * New songs go through both at once. For the songs that are already in the
 * library, services/rematch.js shows a preview in between.
 * Songs edited by a person are never changed.
 */

'use strict';

const { getDB, getConfig, log } = require('../db');
const { identify } = require('./matching');
const { getRecording, versionMarkers, creditText } = require('./musicbrainz');
const { fetchSpecificGenre } = require('./mistral');
const { isGenreValid, normalizeGenre } = require('../utils/genresList');
const { cleanupOrphanedAlbums } = require('./albums');
const { groupKey, planAlbums, applyAlbumPlan } = require('./albumMatch');
const { setSongArtists, creditsFromTags, cleanupOrphanedArtists } = require('./songArtists');

function initMatches(db) {
  const songCols = db.prepare('PRAGMA table_info(songs)').all().map(c => c.name);
  // original_name: name of the uploaded file (it is stored under a random one).
  // import_group: songs of one upload
  for (const [col, type] of [['original_name', 'TEXT'], ['import_group', 'TEXT'], ['disc_number', 'INTEGER'], ['mb_recording_id', 'TEXT']]) {
    if (!songCols.includes(col)) db.exec(`ALTER TABLE songs ADD COLUMN ${col} ${type}`);
  }
  // Recognized right before a restart but not written yet, or failed: once more
  db.prepare("UPDATE songs SET lookup_status = 'pending' WHERE lookup_status IN ('recognized', 'error')").run();
  const albumCols = db.prepare('PRAGMA table_info(albums)').all().map(c => c.name);
  if (!albumCols.includes('is_user_edited')) db.exec('ALTER TABLE albums ADD COLUMN is_user_edited INTEGER DEFAULT 0');
  // What a song was recognized as. applied = 0: only found so far (preview)
  db.exec(`
    CREATE TABLE IF NOT EXISTS song_matches (
      song_id     TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
      status      TEXT NOT NULL,            -- 'matched' | 'review' | 'unmatched'
      source      TEXT,
      reason      TEXT,
      recording   TEXT,
      suggestions TEXT,
      tags        TEXT,
      group_key   TEXT,
      applied     INTEGER NOT NULL DEFAULT 0,
      updated_at  INTEGER DEFAULT (unixepoch()),
      PRIMARY KEY (song_id, applied)
    );
    CREATE INDEX IF NOT EXISTS idx_song_matches_group ON song_matches(group_key);
  `);
}

const parse = text => { try { return JSON.parse(text); } catch { return null; } };

function getSong(db, id) {
  return db.prepare(`
    SELECT s.*, ar.name AS artist_name, al.title AS album_title
    FROM songs s LEFT JOIN artists ar ON ar.id = s.artist_id LEFT JOIN albums al ON al.id = s.album_id
    WHERE s.id = ?
  `).get(id);
}

function storeMatch(db, song, match) {
  const recording = match.recording || null;
  db.prepare(`
    INSERT OR REPLACE INTO song_matches (song_id, status, source, reason, recording, suggestions, tags, group_key, applied, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, unixepoch())
  `).run(song.id, match.status, match.source || null, match.reason || null, recording && JSON.stringify(recording),
    JSON.stringify(match.suggestions || []), JSON.stringify(match.tags || {}), groupKey(song, match.tags));
}

/** Finds out what a song is and remembers it. Throws when a service is down. */
async function recognizeSong(songId) {
  const db = getDB();
  const song = getSong(db, songId);
  if (!song) return null;
  const file = require('../routes/admin').findSongFile(song.filename);
  const match = await identify(song, file);
  if (match.status === 'matched') match.recording.genre = await genreFor(song, match);
  if (!db.prepare('SELECT 1 FROM songs WHERE id = ?').get(songId)) return null; // deleted meanwhile
  storeMatch(db, song, match);
  return match;
}

/** A genre of cumu's list; only when the song has none. */
async function genreFor(song, { recording }) {
  if (isGenreValid(song.genre)) return null;
  const known = recording.genres.map(normalizeGenre).find(Boolean);
  if (known) return known;
  const cfg = getConfig();
  if (!cfg.mistralApiKey) return null;
  return fetchSpecificGenre({ title: recording.title, artist: creditText(recording.credits), album: song.album_title }, cfg.mistralApiKey, cfg.aiModel);
}

/** MusicBrainz' title, or the song's own when only that says "(Live)" etc. */
function finalTitle(recording, tags, song) {
  const own = tags.title || song.title;
  const more = versionMarkers(own).some(m => !versionMarkers(recording.title).includes(m));
  return more && tags.title ? own : recording.title;
}

function loadItems(db, songIds, applied = 0) {
  const row = db.prepare('SELECT m.*, s.filename FROM song_matches m JOIN songs s ON s.id = m.song_id WHERE m.song_id = ? AND m.applied = ?');
  return songIds.map(id => row.get(id, applied)).filter(Boolean).map(m => ({
    id: m.song_id, key: m.group_key, status: m.status, source: m.source, tags: parse(m.tags) || {}, recording: parse(m.recording),
  }));
}

/** Songs of the same groups that were recognized before (their album may win). */
function loadCompanions(db, items) {
  const have = new Set(items.map(i => i.id));
  const ids = new Set();
  const inGroup = db.prepare(`
    SELECT m.song_id FROM song_matches m JOIN songs s ON s.id = m.song_id
    WHERE m.group_key = ? AND m.applied = 1 AND COALESCE(s.is_user_edited, 0) = 0
  `);
  for (const key of new Set(items.map(i => i.key))) for (const r of inGroup.all(key)) if (!have.has(r.song_id)) ids.add(r.song_id);
  return loadItems(db, [...ids], 1);
}

/**
 * Songs nothing recognized and without album artist tag: the artist of their
 * album tells that "Sido & Olexesh" on an album by Sido are two artists.
 */
function fillAlbumArtists(items, plans) {
  for (const plan of plans) {
    if (!plan.artist?.name) continue;
    const ids = new Set(plan.songIds);
    for (const item of items) {
      if (!item.recording && !item.tags.albumArtist && ids.has(item.id)) item.tags = { ...item.tags, albumArtist: plan.artist.name };
    }
  }
}

/** The artists a song gets, or null to leave them as they are. */
function creditsFor(item, song) {
  if (item.recording) return item.recording.credits;
  // Not recognized: the file's own artists, unless the library already says
  // something else
  const credits = creditsFromTags(item.tags);
  const untouched = !song.artist_name || song.artist_name === item.tags.artist || song.artist_name === credits[0]?.name;
  return credits.length && untouched ? credits : null;
}

/** Writes stored matches into the library. force: also songs edited by hand */
function applyMatches(songIds, { force = false } = {}) {
  const db = getDB();
  db.transaction(() => {
    const items = loadItems(db, songIds).filter(i => {
      const song = db.prepare('SELECT is_user_edited, is_audiobook FROM songs WHERE id = ?').get(i.id);
      return !song.is_audiobook && (force || !song.is_user_edited);
    });
    const plans = planAlbums([...items, ...loadCompanions(db, items)]);
    fillAlbumArtists(items, plans);
    const replacedArtists = new Map();
    for (const item of items) {
      const song = getSong(db, item.id);
      const credits = creditsFor(item, song);
      if (credits) {
        const mainId = setSongArtists(db, song.id, credits);
        if (song.artist_id && mainId && song.artist_id !== mainId) replacedArtists.set(song.artist_id, mainId);
      }
      if (item.recording) {
        db.prepare('UPDATE songs SET title = ?, genre = COALESCE(?, genre), mb_recording_id = ? WHERE id = ?')
          .run(finalTitle(item.recording, item.tags, song), item.recording.genre || null, item.recording.id, song.id);
      }
      db.prepare('UPDATE songs SET lookup_status = ? WHERE id = ?').run(item.status, song.id);
      db.prepare('DELETE FROM song_matches WHERE song_id = ? AND applied = 1').run(song.id);
      db.prepare('UPDATE song_matches SET applied = 1 WHERE song_id = ?').run(song.id);
    }
    for (const plan of plans) applyAlbumPlan(db, plan);
    cleanupOrphanedAlbums(db);
    cleanupOrphanedArtists(db, replacedArtists);
  })();
}

/**
 * What applyMatches would change, without changing anything:
 * [{ id, status, source, before, after }] with title, artists and album
 */
function previewMatches(songIds) {
  const db = getDB();
  const items = loadItems(db, songIds);
  const albums = new Map();
  const plans = planAlbums(items);
  fillAlbumArtists(items, plans);
  for (const plan of plans) for (const id of plan.songIds) albums.set(id, plan);
  const albumOf = db.prepare('SELECT al.title, al.is_user_edited, ar.name AS artist FROM albums al LEFT JOIN artists ar ON ar.id = al.artist_id WHERE al.id = ?');
  return items.map(item => {
    const song = getSong(db, item.id);
    const album = (song.album_id && albumOf.get(song.album_id)) || {};
    const plan = album.is_user_edited ? null : albums.get(item.id);
    const credits = creditsFor(item, song);
    const before = { title: song.title, artist: song.artist_credit || song.artist_name, album: album.title || null, albumArtist: album.artist || null };
    const after = {
      title: item.recording ? finalTitle(item.recording, item.tags, song) : song.title,
      artist: credits ? creditText(credits) : before.artist,
      album: plan ? plan.title : before.album,
      albumArtist: plan?.artist ? plan.artist.name : before.albumArtist,
    };
    // Also a change: one artist "A & B" becomes the two artists A and B
    const mainChanges = !!credits && credits[0].name !== song.artist_name;
    return { id: song.id, status: item.status, source: item.source, before, after, changed: mainChanges || Object.keys(after).some(k => (after[k] || null) !== (before[k] || null)) };
  });
}

/** Recognizes one song right away and applies it (lookup button). */
async function processSongLookup(songId) {
  const match = await recognizeSong(songId);
  if (!match) return { ok: false, error: 'Song not found' };
  applyMatches([songId], { force: true });
  if (match.status === 'matched') {
    const { recording } = match;
    log('info', 'metadata', `Erkannt (${match.source}): ${creditText(recording.credits)} – ${recording.title}`);
    return { ok: true, source: match.source, metadata: { title: recording.title, artist: creditText(recording.credits), artists: recording.credits.map(c => c.name) } };
  }
  return { ok: false, status: match.status, reasoning: match.reason };
}

/** The admin picked one of the suggestions (or any MusicBrainz recording). */
async function chooseRecording(songId, recordingId) {
  const db = getDB();
  const song = getSong(db, songId);
  if (!song) return { ok: false, error: 'Lied nicht gefunden' };
  const recording = await getRecording(recordingId);
  if (!recording) return { ok: false, error: 'MusicBrainz kennt diese Aufnahme nicht' };
  const stored = db.prepare('SELECT tags FROM song_matches WHERE song_id = ? AND applied = 1').get(songId);
  recording.genre = await genreFor(song, { recording });
  // The file's title was wrong or missing, so it doesn't count any more
  const tags = { ...(parse(stored?.tags) || {}), title: null, artist: null, artistList: null };
  storeMatch(db, song, { status: 'matched', source: 'Von Hand bestätigt', recording, tags });
  applyMatches([songId], { force: true });
  db.prepare('UPDATE songs SET is_user_edited = 1 WHERE id = ?').run(songId);
  return { ok: true };
}

module.exports = { initMatches, recognizeSong, applyMatches, previewMatches, processSongLookup, chooseRecording };
