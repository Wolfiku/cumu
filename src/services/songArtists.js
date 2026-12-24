/**
 * src/services/songArtists.js
 * The artists of a song: one main artist and any number of further ones.
 *
 *   songs.artist_id       the main artist (decides artist page and album)
 *   song_artists          every artist of the song in order, position 0 = main
 *   songs.artist_credit   the credit as text ("Adel Tawil feat. Matisyahu"),
 *                         only for songs with several artists
 *
 * There is never an artist called "Adel Tawil feat. Matisyahu": both are
 * artists of their own. Where the list comes from, in this order: MusicBrainz,
 * artists the file lists one by one, "feat." and the file's album artist.
 * Other text ("Simon & Garfunkel") is never cut, it may be one name.
 *
 * API answers carry `artists: [{ id, name, role }]` for every song;
 * `artist_name` stays the credit as text for clients that don't know the list.
 */

'use strict';

const { v4: uuidv4 } = require('uuid');
const { normalizeName } = require('./musicbrainz');

function initSongArtists(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS song_artists (
      song_id     TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
      artist_id   TEXT NOT NULL REFERENCES artists(id) ON DELETE CASCADE,
      position    INTEGER NOT NULL DEFAULT 0,
      credited_as TEXT,
      PRIMARY KEY (song_id, artist_id)
    );
    CREATE INDEX IF NOT EXISTS idx_song_artists_artist ON song_artists(artist_id);
  `);
  const cols = db.prepare('PRAGMA table_info(songs)').all().map(c => c.name);
  if (!cols.includes('artist_credit')) db.exec('ALTER TABLE songs ADD COLUMN artist_credit TEXT');
}

// ── Artists ──────────────────────────────────────────────────────────────────

/** Id of the artist named by one credit entry ({ name, mbid }); created if new. */
function artistIdForCredit(db, credit) {
  const name = String(credit?.name || '').trim();
  if (!name) return null;
  if (credit.mbid) {
    const known = db.prepare('SELECT id FROM artists WHERE mb_artist_id = ? AND LOWER(TRIM(name)) = LOWER(?)').get(credit.mbid, name);
    if (known) return known.id;
  }
  const row = db.prepare('SELECT id, mb_artist_id FROM artists WHERE LOWER(TRIM(name)) = LOWER(?)').get(name)
    || (credit.credited && db.prepare('SELECT id, mb_artist_id FROM artists WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))').get(credit.credited))
    // Same artist in another spelling ("Beyonce" / "Beyoncé")
    || (credit.mbid && db.prepare('SELECT id, mb_artist_id FROM artists WHERE mb_artist_id = ?').all(credit.mbid)
      .find(r => normalizeName(db.prepare('SELECT name FROM artists WHERE id = ?').get(r.id).name) === normalizeName(name)));
  if (row) {
    if (credit.mbid && !row.mb_artist_id) db.prepare('UPDATE artists SET mb_artist_id = ? WHERE id = ?').run(credit.mbid, row.id);
    return row.id;
  }
  const id = uuidv4();
  db.prepare('INSERT INTO artists (id, name, mb_artist_id) VALUES (?, ?, ?)').run(id, name, credit.mbid || null);
  return id;
}

function joinCredits(credits) {
  return credits.map((c, i) => (c.credited || c.name) + (i < credits.length - 1 ? (c.join || ', ') : '')).join('').trim();
}

/** Stores the artists of a song. Returns the main artist's id. */
function setSongArtists(db, songId, credits) {
  const list = [];
  for (const credit of credits || []) {
    const id = artistIdForCredit(db, credit);
    if (id && !list.some(l => l.id === id)) list.push({ id, credit });
  }
  db.prepare('DELETE FROM song_artists WHERE song_id = ?').run(songId);
  const insert = db.prepare('INSERT INTO song_artists (song_id, artist_id, position, credited_as) VALUES (?, ?, ?, ?)');
  list.forEach((l, i) => insert.run(songId, l.id, i, l.credit.credited || l.credit.name));
  db.prepare('UPDATE songs SET artist_id = ?, artist_credit = ? WHERE id = ?')
    .run(list[0]?.id || null, list.length > 1 ? joinCredits(list.map(l => l.credit)) : null, songId);
  return list[0]?.id || null;
}

// ── Credits from text (without MusicBrainz) ──────────────────────────────────

const FEAT = /\s*[\(\[]?\b(?:feat|ft|featuring)\b\.?\s+/i;
const GUEST_SEPARATOR = /\s*[,;&]\s*|\s+(?:and|und|x|×)\s+/i;
function clean(text) {
  const name = String(text || '').replace(/^[\s,;&(\[]+|[\s,;&]+$/g, '');
  return /[\(\[]/.test(name) ? name : name.replace(/[\)\]]+$/, '').trim();
}
const guestList = text => String(text || '').split(GUEST_SEPARATOR).map(clean).filter(Boolean);

function build(main, guests, join = ' feat. ') {
  const names = [main, ...guests];
  return names.map((name, i) => ({
    name, join: i === names.length - 1 ? '' : i === 0 ? join : i === names.length - 2 ? ' & ' : ', ',
  }));
}

/** The artists a file's tags name: { artist, artistList, albumArtist, title } */
function creditsFromTags({ artist, artistList, albumArtist, title }) {
  if (artistList?.length > 1) return build(artistList[0].trim(), artistList.slice(1).map(a => a.trim()), ', ');
  let main = String(artist || '').trim();
  if (!main) return [];
  let guests = [];
  let join = ' feat. ';
  const feat = main.match(FEAT);
  if (feat && feat.index > 0) {
    guests = guestList(main.slice(feat.index + feat[0].length));
    main = clean(main.slice(0, feat.index));
  }
  // "Adel Tawil & Mohammed" on an album by "Adel Tawil"
  const owner = String(albumArtist || '').trim();
  if (owner && main.length > owner.length && main.toLowerCase().startsWith(owner.toLowerCase())) {
    const rest = main.slice(owner.length).match(/^\s*(?:[,;&×]|\s(?:and|und|x|vs\.?|with|mit)\s)\s*(.+)$/i);
    if (rest) {
      guests = [...guestList(rest[1]), ...guests];
      if (!feat) join = ', ';
      main = owner;
    }
  }
  const inTitle = !guests.length && String(title || '').match(/[\(\[](?:feat|ft|featuring)\b\.?\s+([^\)\]]+)[\)\]]/i);
  if (inTitle) guests = guestList(inTitle[1]);
  if (guests.length === 1 && join === ', ') join = ' & ';
  return build(main, guests.filter(g => g.toLowerCase() !== main.toLowerCase()), join);
}

/**
 * The artists a person typed into the edit form. ";" separates artists for
 * certain, so does "feat."; "&" and "," only after an artist of the library
 * ("Adel Tawil & Mohammed"), otherwise the text is one name.
 */
function creditsFromInput(db, text) {
  const value = String(text || '').trim();
  if (!value) return [];
  if (value.includes(';')) {
    const names = value.split(';').map(n => n.trim()).filter(Boolean);
    return build(names[0], names.slice(1), names.length === 2 ? ' & ' : ', ');
  }
  const exists = name => db.prepare(`SELECT 1 FROM artists ar WHERE LOWER(TRIM(ar.name)) = LOWER(TRIM(?))
    AND (ar.mb_artist_id IS NOT NULL OR EXISTS (SELECT 1 FROM songs s WHERE s.artist_id = ar.id))`).get(name);
  if (exists(value)) return build(value, []);
  let owner = null;
  for (const m of value.matchAll(/\s*[,&×]\s*|\s+(?:x|und|and)\s+/gi)) {
    const head = value.slice(0, m.index).trim();
    if (head && exists(head)) owner = head;
  }
  return creditsFromTags({ artist: value, albumArtist: owner });
}

/**
 * Artist typed for a song: unchanged text keeps the artists as they are.
 * Returns the main artist's id.
 */
function applyArtistInput(db, song, text) {
  const current = db.prepare('SELECT COALESCE(s.artist_credit, ar.name) AS credit FROM songs s LEFT JOIN artists ar ON ar.id = s.artist_id WHERE s.id = ?').get(song.id)?.credit;
  const names = db.prepare('SELECT COALESCE(sa.credited_as, ar.name) AS name FROM song_artists sa JOIN artists ar ON ar.id = sa.artist_id WHERE sa.song_id = ? ORDER BY sa.position').all(song.id).map(a => a.name).join('; ');
  const value = String(text || '').trim();
  if (value === String(current || '').trim() || (value && value === names)) return song.artist_id;
  return setSongArtists(db, song.id, creditsFromInput(db, value));
}

// ── Cleanup ──────────────────────────────────────────────────────────────────

/**
 * Deletes artists nothing refers to any more ("Adel Tawil & Mohammed" once
 * the song names both). Saved in a library, it becomes its main artist there.
 * `replacements`: Map old artist id -> main artist id
 */
function cleanupOrphanedArtists(db, replacements = new Map()) {
  const orphans = db.prepare(`
    SELECT ar.* FROM artists ar
    WHERE NOT EXISTS (SELECT 1 FROM songs s WHERE s.artist_id = ar.id)
      AND NOT EXISTS (SELECT 1 FROM albums al WHERE al.artist_id = ar.id)
      AND NOT EXISTS (SELECT 1 FROM song_artists sa WHERE sa.artist_id = ar.id)
  `).all();
  for (const artist of orphans) {
    const target = replacements.get(artist.id);
    if (target && target !== artist.id) {
      for (const row of db.prepare('SELECT rowid, user_id FROM library WHERE artist_id = ?').all(artist.id)) {
        const has = db.prepare('SELECT 1 FROM library WHERE user_id = ? AND artist_id = ?').get(row.user_id, target);
        if (has) db.prepare('DELETE FROM library WHERE rowid = ?').run(row.rowid);
        else db.prepare('UPDATE library SET artist_id = ? WHERE rowid = ?').run(target, row.rowid);
      }
    } else if (db.prepare('SELECT 1 FROM library WHERE artist_id = ?').get(artist.id)) {
      continue; // somebody saved this artist
    }
    db.prepare('DELETE FROM artists WHERE id = ?').run(artist.id);
    for (const file of [artist.image, artist.banner]) {
      if (file) { try { require('./coverArt').deleteCoverIfUnused(db, file); } catch {} }
    }
  }
}

// ── API answers ──────────────────────────────────────────────────────────────

const isSong = o => typeof o.id === 'string' && 'artist_id' in o && 'album_id' in o && 'title' in o;

function collectSongs(value, out, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return;
  if (Array.isArray(value)) { for (const v of value) collectSongs(v, out, depth + 1); return; }
  if (isSong(value)) { out.push(value); return; }
  for (const key of Object.keys(value)) collectSongs(value[key], out, depth + 1);
}

/** Adds `artists` to every song somewhere in `payload` (changed in place). */
function attachArtists(db, payload) {
  const songs = [];
  collectSongs(payload, songs);
  if (!songs.length) return payload;
  const bySong = new Map();
  const ids = [...new Set(songs.map(s => s.id))];
  for (let i = 0; i < ids.length; i += 500) {
    const part = ids.slice(i, i + 500);
    const rows = db.prepare(`
      SELECT sa.song_id, sa.artist_id AS id, COALESCE(sa.credited_as, ar.name) AS name
      FROM song_artists sa JOIN artists ar ON ar.id = sa.artist_id
      WHERE sa.song_id IN (${part.map(() => '?').join(',')}) ORDER BY sa.song_id, sa.position
    `).all(...part);
    for (const { song_id, id, name } of rows) {
      if (!bySong.has(song_id)) bySong.set(song_id, []);
      const list = bySong.get(song_id);
      list.push({ id, name, role: list.length ? 'secondary' : 'main' });
    }
  }
  for (const song of songs) {
    song.artists = bySong.get(song.id)
      || (song.artist_id && song.artist_name ? [{ id: song.artist_id, name: song.artist_name, role: 'main' }] : []);
    if (song.artist_credit) song.artist_name = song.artist_credit;
    delete song.artist_credit;
  }
  return payload;
}

/** Express middleware: songs in JSON answers carry their artists. */
function withArtists(getDB) {
  return (req, res, next) => {
    const json = res.json.bind(res);
    res.json = body => {
      try { attachArtists(getDB(), body); } catch (err) { console.error('[cumu] song artists error:', err.message); }
      return json(body);
    };
    next();
  };
}

module.exports = {
  initSongArtists, artistIdForCredit, setSongArtists, creditsFromTags, creditsFromInput, applyArtistInput,
  cleanupOrphanedArtists, attachArtists, withArtists,
};
