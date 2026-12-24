/**
 * src/routes/api.js
 * Core music library API — all routes require OAuth2 Bearer auth.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const { v4: uuidv4 } = require('uuid');
const { getDB, getConfig, getOrCreateArtist } = require('../db');
const { applyArtistInput, cleanupOrphanedArtists } = require('../services/songArtists');
const { cleanupOrphanedAlbums, resolveEditedSongAlbum } = require('../services/albums');
const { resolveSongAlias } = require('../services/dedupe');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const { fetchPodcastSearchResults } = require('./podcasts');
const { searchLibrary, prepareQuery, scoreText } = require('../services/search');
const audiobooks = require('../services/audiobooks');
const artistArt = require('../services/artistArt');
const { musicOnly, isSpeechGenre } = audiobooks;
const sharing = require('../services/playlistSharing');
const social = require('../services/social');

const router = express.Router();

// ── Genre Central Config ───────────────────────────────────────────────────
router.get('/genres/config', requireAuth, (req, res) => {
  try {
    const genresPath = path.join(__dirname, '../../data/genres.json');
    if (fs.existsSync(genresPath)) {
      const data = fs.readFileSync(genresPath, 'utf8');
      return res.json(JSON.parse(data));
    }
    res.json({});
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ── Home / Recommendations ─────────────────────────────────────────────────
router.get('/home', requireAuth, (req, res) => {
  const db = getDB();
  const userId = req.user.id;

  const recentlyPlayed = db.prepare(`
    SELECT s.*, al.title as album_title, al.cover, ar.name as artist_name
    FROM (
      SELECT song_id, MAX(played_at) AS last_played
      FROM play_history WHERE user_id = ?
        AND song_id NOT IN (SELECT id FROM songs WHERE is_audiobook = 1)
      GROUP BY song_id ORDER BY last_played DESC LIMIT 10
    ) r
    JOIN songs s ON s.id = r.song_id
    LEFT JOIN albums al ON al.id = s.album_id
    LEFT JOIN artists ar ON ar.id = s.artist_id
    ORDER BY r.last_played DESC
  `).all(userId);

  const mostPlayed = db.prepare(`
    SELECT s.*, al.title as album_title, al.cover, ar.name as artist_name
    FROM songs s
    LEFT JOIN albums al ON al.id = s.album_id
    LEFT JOIN artists ar ON ar.id = s.artist_id
    WHERE ${musicOnly('s')}
    ORDER BY s.play_count DESC LIMIT 10
  `).all();

  const newSongs = db.prepare(`
    SELECT s.*, al.title as album_title, al.cover, ar.name as artist_name
    FROM songs s
    LEFT JOIN albums al ON al.id = s.album_id
    LEFT JOIN artists ar ON ar.id = s.artist_id
    WHERE ${musicOnly('s')}
    ORDER BY s.created_at DESC LIMIT 10
  `).all();

  // Albums this user listened to most in the last 3 months. With too little
  // listening history the section shows the newest albums instead.
  const since = Math.floor(Date.now() / 1000) - 90 * 24 * 3600;
  let topAlbums = db.prepare(`
    SELECT al.*, ar.name as artist_name, COUNT(*) as plays
    FROM play_history ph
    JOIN songs s ON s.id = ph.song_id
    JOIN albums al ON al.id = s.album_id
    LEFT JOIN artists ar ON ar.id = al.artist_id
    WHERE ph.user_id = ? AND ph.played_at >= ? AND ${musicOnly('s')}
    GROUP BY al.id
    HAVING plays >= 3
    ORDER BY plays DESC, MAX(ph.played_at) DESC
    LIMIT 10
  `).all(userId, since);
  let topAlbumsMode = 'mostPlayed';
  if (topAlbums.length < 3) {
    topAlbumsMode = 'new';
    topAlbums = db.prepare(`
      SELECT al.*, ar.name as artist_name
      FROM albums al
      LEFT JOIN artists ar ON ar.id = al.artist_id
      WHERE EXISTS (SELECT 1 FROM songs s WHERE s.album_id = al.id AND ${musicOnly('s')})
      ORDER BY al.created_at DESC
      LIMIT 10
    `).all();
  }

  // Everything the app's start page needs in one request (older app
  // versions ignore these fields and fetch the full lists themselves)
  const newAlbums = db.prepare(`
    SELECT al.*, ar.name as artist_name,
      (SELECT COUNT(*) FROM songs s WHERE s.album_id = al.id) as song_count
    FROM albums al
    LEFT JOIN artists ar ON ar.id = al.artist_id
    WHERE EXISTS (SELECT 1 FROM songs s WHERE s.album_id = al.id AND ${musicOnly('s')})
    ORDER BY al.created_at DESC
    LIMIT 13
  `).all();

  // Artists with a picture first, then the ones with the most songs
  const artists = db.prepare(`
    SELECT ar.*, c.song_count,
      (SELECT COUNT(*) FROM albums al WHERE al.artist_id = ar.id) as album_count
    FROM artists ar
    JOIN (SELECT artist_id, COUNT(*) AS song_count FROM songs s WHERE artist_id IS NOT NULL AND ${musicOnly('s')} GROUP BY artist_id) c
      ON c.artist_id = ar.id
    ORDER BY (ar.image IS NULL OR ar.image = '') ASC, c.song_count DESC
    LIMIT 12
  `).all();

  const cumuPlaylists = playlistSummaries(db, userId).filter(p => p.is_generated === 1 && p.is_owner === 1 && p.song_count > 0);
  // Public playlists of other users, for the start page
  const publicPlaylists = sharing.discoverPublic(db, userId, null, 12);

  // Audiobooks get their own section: started books first, then the newest
  const books = audiobooks.listBooks(db, userId);
  const continueBooks = audiobooks.continueListening(books);
  const startedIds = new Set(continueBooks.map(b => b.id));

  res.json({
    recentlyPlayed, mostPlayed, newSongs, topAlbums, topAlbumsMode,
    newAlbums, artists, cumuPlaylists, publicPlaylists, genres: genreStats(db, userId),
    inboxUnread: social.unreadCount(db, userId),
    audiobooks: {
      continue: continueBooks.slice(0, 10),
      recent: books.filter(b => !startedIds.has(b.id)).slice(0, 12),
      total: books.length,
    },
  });
});

// ── Shared helpers ─────────────────────────────────────────────────────────

function isGeneratedPlaylist(pl) {
  return (pl.is_generated === 1 || (pl.description && pl.description.includes('[dynamic:'))) ? 1 : 0;
}

/**
 * The user's playlists without the full song rows: count, cover and the song
 * ids (enough for lists and download badges). Two queries in total.
 */
function playlistSummaries(db, userId) {
  // Own playlists, shared with the user, and saved public ones
  const rows = sharing.libraryPlaylistRows(db, userId);
  if (!rows.length) return [];
  const ids = rows.map(r => r.id);
  const entries = db.prepare(`
    SELECT ps.playlist_id, ps.song_id, COALESCE(s.cover, al.cover) AS cover
    FROM playlist_songs ps
    JOIN songs s ON s.id = ps.song_id
    LEFT JOIN albums al ON al.id = s.album_id
    WHERE ps.playlist_id IN (${ids.map(() => '?').join(',')})
    ORDER BY ps.playlist_id, ps.position ASC
  `).all(...ids);
  const byList = new Map();
  for (const e of entries) {
    let l = byList.get(e.playlist_id);
    if (!l) byList.set(e.playlist_id, l = { ids: [], cover: null });
    l.ids.push(e.song_id);
    if (!l.cover && e.cover) l.cover = e.cover;
  }
  return rows.map(pl => {
    const l = byList.get(pl.id) || { ids: [], cover: null };
    return {
      ...sharing.decorate(db, pl, userId),
      is_generated: isGeneratedPlaylist(pl),
      song_count: l.ids.length,
      song_ids: l.ids,
      cover: pl.cover || l.cover,
    };
  });
}

function readExtraSettings(db, userId) {
  const row = db.prepare('SELECT extra_settings FROM user_state WHERE user_id = ?').get(userId);
  try { return JSON.parse(row?.extra_settings || '{}') || {}; } catch { return {}; }
}

/** Favourite song ids, shared with the web app through the synced settings. */
function readFavorites(db, userId) {
  const fav = readExtraSettings(db, userId).favorites;
  return Array.isArray(fav) ? fav.filter(id => typeof id === 'string') : [];
}

function writeFavorites(db, userId, ids) {
  const exists = db.prepare('SELECT 1 FROM user_state WHERE user_id = ?').get(userId);
  if (!exists) {
    db.prepare(`INSERT INTO user_state (user_id, volume, last_song_id, last_position, theme, extra_settings, version, updated_at)
      VALUES (?, 1.0, NULL, 0, 'standard', '{}', 0, unixepoch())`).run(userId);
  }
  const extra = { ...readExtraSettings(db, userId), favorites: ids };
  db.prepare('UPDATE user_state SET extra_settings = ?, version = version + 1, updated_at = unixepoch() WHERE user_id = ?')
    .run(JSON.stringify(extra), userId);
  const st = db.prepare('SELECT * FROM user_state WHERE user_id = ?').get(userId);
  // Tell the open web tabs, so their favourites update right away
  try {
    require('../websocket').pushStateUpdate(userId, {
      volume: st.volume, lastSongId: st.last_song_id, lastPosition: st.last_position,
      theme: 'standard', extraSettings: extra, version: st.version,
    });
  } catch (_) {}
}

function genreStats(db, userId) {
  const topGenresRaw = db.prepare(`
    SELECT genre, COUNT(*) as count 
    FROM songs s
    WHERE genre IS NOT NULL AND genre != '' AND ${musicOnly('s')}
    GROUP BY genre 
    ORDER BY count DESC 
    LIMIT 3
  `).all();

  // Enrich each genre with the top artist name
  const topArtistStmt = db.prepare(`
    SELECT ar.name, COUNT(*) as cnt
    FROM songs s
    LEFT JOIN artists ar ON ar.id = s.artist_id
    WHERE LOWER(TRIM(s.genre)) = LOWER(?) AND ar.name IS NOT NULL AND ar.name != '' AND ${musicOnly('s')}
    GROUP BY ar.name
    ORDER BY cnt DESC
    LIMIT 1
  `);
  const topGenres = topGenresRaw.map(g => {
    const topArtistRow = topArtistStmt.get(g.genre);
    return { ...g, topArtist: topArtistRow ? topArtistRow.name : null };
  });

  const mostPlayed = db.prepare(`
    SELECT s.genre, COUNT(*) as count
    FROM play_history ph
    JOIN songs s ON s.id = ph.song_id
    WHERE ph.user_id = ? AND s.genre IS NOT NULL AND s.genre != '' AND ${musicOnly('s')}
    GROUP BY s.genre
    ORDER BY count DESC
    LIMIT 1
  `).get(userId);

  return { topGenres, mostPlayedGenre: mostPlayed ? mostPlayed.genre : null };
}
// ── Genre Stats ────────────────────────────────────────────────────────────
router.get('/genres/stats', requireAuth, (req, res) => {
  res.json(genreStats(getDB(), req.user.id));
});

// ── Genre Details ───────────────────────────────────────────────────────────
router.get('/genres/detail/:genre', requireAuth, (req, res) => {
  const db = getDB();
  const rawGenre = req.params.genre;
  if (!rawGenre) return res.status(400).json({ error: 'Genre is required' });

  const norm = rawGenre.trim();
  const likeNorm = `%${norm}%`;
  // Genre pages and the mixes built from them are music only (a speech genre
  // page lists its audiobook chapters, they are never mixed into music)
  const only = isSpeechGenre(norm) ? '' : `AND ${musicOnly('s')}`;

  const songs = db.prepare(`
    SELECT s.*, al.title as album_title, al.cover, ar.name as artist_name
    FROM songs s
    LEFT JOIN albums al ON al.id = s.album_id
    LEFT JOIN artists ar ON ar.id = s.artist_id
    WHERE (LOWER(TRIM(s.genre)) = LOWER(?) OR s.genre LIKE ?) ${only}
    ORDER BY s.play_count DESC, s.created_at DESC
  `).all(norm, likeNorm);

  const topSongs = songs.slice(0, 5);

  const featuredArtists = db.prepare(`
    SELECT DISTINCT ar.*
    FROM artists ar
    JOIN songs s ON s.artist_id = ar.id
    WHERE (LOWER(TRIM(s.genre)) = LOWER(?) OR s.genre LIKE ?) ${only}
    ORDER BY ar.name ASC
  `).all(norm, likeNorm);

  const albums = db.prepare(`
    SELECT DISTINCT al.*, ar.name as artist_name
    FROM albums al
    JOIN songs s ON s.album_id = al.id
    LEFT JOIN artists ar ON ar.id = al.artist_id
    WHERE (LOWER(TRIM(s.genre)) = LOWER(?) OR s.genre LIKE ?) ${only}
    ORDER BY al.title ASC
  `).all(norm, likeNorm);

  res.json({
    genre: rawGenre,
    topSongs,
    featuredArtists,
    albums,
    songs
  });
});


// ── Search ─────────────────────────────────────────────────────────────────
router.get('/search', requireAuth, async (req, res) => {
  const { q } = req.query;
  if (!q) return res.json({ songs: [], albums: [], artists: [], playlists: [], podcasts: [] });
  const db = getDB();
  const userId = req.user.id;

  const { topResult, songs, albums, artists, playlists: rankedPlaylists } = searchLibrary(db, q, userId);
  const pq = prepareQuery(q);
  const audiobookResults = audiobooks.searchBooks(db, userId, (t) => scoreText(pq, t), 10);
  const playlists = rankedPlaylists.map(pl => {
    pl = sharing.decorate(db, pl, userId);
    const pSongs = db.prepare(`
      SELECT s.*, al.title as album_title, al.cover, ar.name as artist_name
      FROM playlist_songs ps
      JOIN songs s ON s.id=ps.song_id
      LEFT JOIN albums al ON al.id=s.album_id
      LEFT JOIN artists ar ON ar.id=s.artist_id
      WHERE ps.playlist_id=?
      ORDER BY ps.position ASC
    `).all(pl.id);
    const is_generated = (pl.is_generated === 1 || (pl.description && pl.description.includes('[dynamic:'))) ? 1 : 0;
    return { ...pl, is_generated, songs: pSongs };
  });
  if (topResult && topResult.type === 'playlist') {
    topResult.item = playlists.find(p => p.id === topResult.item.id) || topResult.item;
  }

  let podcasts = [];
  const userState = db.prepare('SELECT extra_settings FROM user_state WHERE user_id = ?').get(userId);
  let podcastSearchEnabled = true;
  if (userState && userState.extra_settings) {
    try {
      const extra = JSON.parse(userState.extra_settings);
      if (extra.podcastSearchEnabled !== undefined) {
        podcastSearchEnabled = !!extra.podcastSearchEnabled;
      }
    } catch (e) {}
  }

  if (podcastSearchEnabled) {
    podcasts = await fetchPodcastSearchResults(q);
  }

  res.json({ topResult, songs, albums, artists, playlists, podcasts, audiobooks: audiobookResults });
});

// ── Songs ──────────────────────────────────────────────────────────────────
router.get('/songs', requireAuth, (req, res) => {
  const db = getDB();
  // Music only (shuffle-all mixes use this list); ?audiobooks=1 includes the chapters
  const where = req.query.audiobooks === '1' ? '' : `WHERE ${musicOnly('s')}`;
  const songs = db.prepare(`SELECT s.*, al.title as album_title, al.cover, ar.name as artist_name FROM songs s LEFT JOIN albums al ON al.id=s.album_id LEFT JOIN artists ar ON ar.id=s.artist_id ${where} ORDER BY s.created_at DESC`).all();
  res.json(songs);
});

router.get('/songs/:id', requireAuth, (req, res) => {
  const db = getDB();
  const query = db.prepare(`SELECT s.*, al.title as album_title, al.cover, ar.name as artist_name FROM songs s LEFT JOIN albums al ON al.id=s.album_id LEFT JOIN artists ar ON ar.id=s.artist_id WHERE s.id=?`);
  let song = query.get(req.params.id);
  // Songs merged as duplicates answer under the id of the song they were merged into
  if (!song) {
    const aliasId = resolveSongAlias(db, req.params.id);
    if (aliasId) song = query.get(aliasId);
  }
  if (!song) return res.status(404).json({ error: 'Not found' });
  res.json(song);
});

router.post('/songs/:id/play', requireAuth, (req, res) => {
  const db = getDB();
  db.prepare('INSERT INTO play_history (user_id, song_id) VALUES (?, ?)').run(req.user.id, req.params.id);
  // Privacy: the user may keep their plays out of server-wide numbers
  if (social.getPrivacy(db, req.user.id).count_in_stats) {
    db.prepare('UPDATE songs SET play_count = play_count + 1 WHERE id = ?').run(req.params.id);
  }
  res.json({ success: true });
});


const handleSongUpdate = (req, res) => {
  try {
    const db = getDB();
    const { title, artist, album, genre, year, track_number, is_audiobook } = req.body;
    const song = db.prepare('SELECT * FROM songs WHERE id=?').get(req.params.id);
    if (!song) return res.status(404).json({ error: 'Song not found' });

    let artistId = song.artist_id;
    if (artist !== undefined) artistId = applyArtistInput(db, song, artist);
    let albumId = song.album_id;
    if (album !== undefined) albumId = album ? resolveEditedSongAlbum(db, song, album, artistId, { year, genre }) : null;

    db.prepare(`
      UPDATE songs 
      SET title=COALESCE(?,title), 
          artist_id=?, 
          album_id=?, 
          genre=COALESCE(?,genre), 
          year=COALESCE(?,year), 
          track_number=COALESCE(?,track_number), 
          is_audiobook=COALESCE(?,is_audiobook),
          is_user_edited=1
      WHERE id=?
    `).run(
      title || null, 
      artistId, 
      albumId, 
      genre || null, 
      year || null, 
      track_number || null, 
      is_audiobook != null ? (is_audiobook ? 1 : 0) : null, 
      req.params.id
    );
    cleanupOrphanedAlbums(db);
    cleanupOrphanedArtists(db);

    const updated = db.prepare(`
      SELECT s.*, al.title as album_title, al.cover, ar.name as artist_name 
      FROM songs s 
      LEFT JOIN albums al ON al.id=s.album_id 
      LEFT JOIN artists ar ON ar.id=s.artist_id 
      WHERE s.id=?
    `).get(req.params.id);

    res.json({ success: true, song: updated });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update song: ' + err.message });
  }
};

router.put('/songs/:id', requireAuth, handleSongUpdate);
router.post('/songs/:id/edit', requireAuth, handleSongUpdate);

// ── Albums ─────────────────────────────────────────────────────────────────
router.get('/albums', requireAuth, (req, res) => {
  const db = getDB();
  const albums = db.prepare(`
    SELECT al.*, ar.name as artist_name, (SELECT COUNT(*) FROM songs s WHERE s.album_id = al.id) as song_count
    FROM albums al
    LEFT JOIN artists ar ON ar.id=al.artist_id
    ORDER BY al.created_at DESC
  `).all();
  res.json(albums);
});

router.get('/albums/:id', requireAuth, (req, res) => {
  const db = getDB();
  const album = db.prepare(`SELECT al.*, ar.name as artist_name FROM albums al LEFT JOIN artists ar ON ar.id=al.artist_id WHERE al.id=?`).get(req.params.id);
  if (!album) return res.status(404).json({ error: 'Not found' });
  // Each song carries the album's cover (and title) like in every other list,
  // so the player shows the cover when a song is started from the album page
  const songs = db.prepare(`
    SELECT s.*, al.title as album_title, COALESCE(al.cover, s.cover) as cover, ar.name as artist_name
    FROM songs s
    LEFT JOIN albums al ON al.id = s.album_id
    LEFT JOIN artists ar ON ar.id = s.artist_id
    WHERE s.album_id = ? ORDER BY COALESCE(s.disc_number, 1) ASC, s.track_number ASC
  `).all(req.params.id);
  res.json({ ...album, songs });
});

router.put('/albums/:id', requireAuth, (req, res) => {
  try {
    const db = getDB();
    const { title, artist, year, genre, is_audiobook } = req.body;
    const album = db.prepare('SELECT * FROM albums WHERE id=?').get(req.params.id);
    if (!album) return res.status(404).json({ error: 'Album not found' });

    let artistId = album.artist_id;
    if (artist !== undefined) artistId = artist ? getOrCreateArtist(db, artist) : null;
    db.prepare('UPDATE albums SET title=COALESCE(?,title), artist_id=?, year=COALESCE(?,year), genre=COALESCE(?,genre), is_user_edited=1 WHERE id=?')
      .run(title || null, artistId, year || null, genre || null, req.params.id);

    if (is_audiobook != null) {
      db.prepare('UPDATE songs SET is_audiobook=? WHERE album_id=?').run(is_audiobook ? 1 : 0, req.params.id);
    }
    const updated = db.prepare('SELECT al.*, ar.name as artist_name FROM albums al LEFT JOIN artists ar ON ar.id=al.artist_id WHERE al.id=?').get(req.params.id);
    res.json({ success: true, album: updated });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save album: ' + err.message });
  }
});

// ── Artists ────────────────────────────────────────────────────────────────
router.get('/artists', requireAuth, (req, res) => {
  const db = getDB();
  const artists = db.prepare(`SELECT ar.*, (SELECT COUNT(*) FROM songs s WHERE s.artist_id=ar.id) as song_count, (SELECT COUNT(*) FROM albums al WHERE al.artist_id=ar.id) as album_count FROM artists ar
    -- Guests of single songs have a page, but don't fill the list
    WHERE NOT EXISTS (SELECT 1 FROM song_artists sa WHERE sa.artist_id = ar.id)
      OR EXISTS (SELECT 1 FROM songs s WHERE s.artist_id = ar.id) OR EXISTS (SELECT 1 FROM albums al WHERE al.artist_id = ar.id)
    ORDER BY ar.name`).all();
  res.json(artists);
});

router.get('/artists/:id', requireAuth, (req, res) => {
  const db = getDB();
  const artist = db.prepare(`SELECT * FROM artists WHERE id=?`).get(req.params.id);
  if (!artist) return res.status(404).json({ error: 'Not found' });
  // Music only; the artist's audiobooks come as their own list
  const albums = db.prepare(`SELECT * FROM albums WHERE artist_id=? AND COALESCE(is_audiobook,0)=0 ORDER BY year DESC`).all(req.params.id);
  // Songs carry the artist name and album cover like every other list
  const songs  = db.prepare(`SELECT s.*, al.title as album_title, COALESCE(al.cover, s.cover) as cover, ar.name as artist_name FROM songs s LEFT JOIN albums al ON al.id=s.album_id LEFT JOIN artists ar ON ar.id=s.artist_id WHERE (s.artist_id=? OR s.id IN (SELECT song_id FROM song_artists WHERE artist_id=?)) AND ${musicOnly('s')} ORDER BY (s.artist_id=?) DESC, s.created_at DESC`).all(req.params.id, req.params.id, req.params.id);
  // Albums of others with a song this artist takes part in
  const appearsOn = db.prepare(`SELECT DISTINCT al.*, ar.name as artist_name FROM song_artists sa JOIN songs s ON s.id=sa.song_id JOIN albums al ON al.id=s.album_id LEFT JOIN artists ar ON ar.id=al.artist_id WHERE sa.artist_id=? AND al.artist_id IS NOT ? AND COALESCE(al.is_audiobook,0)=0 ORDER BY al.year DESC`).all(req.params.id, req.params.id);
  const books = audiobooks.listBooks(db, req.user.id).filter(b => b.artist_id === req.params.id);
  // No pictures yet: fanart.tv is asked in the background (next visit shows them)
  if (songs.length) artistArt.request(db, artist);
  res.json({ ...artist, albums, appears_on: appearsOn, songs, audiobooks: books });
});

// ── Playlists ──────────────────────────────────────────────────────────────
// Own playlists, playlists shared with the user and public ones they saved.
// Every answer carries visibility, owner_username, access, can_edit, saved.

const PLAYLIST_SONGS_SQL = `
  SELECT s.*, al.title as album_title, COALESCE(al.cover, s.cover) as cover, ar.name as artist_name,
    ps.added_by, ab.username as added_by_username, ps.added_at
  FROM playlist_songs ps
  JOIN songs s ON s.id=ps.song_id
  LEFT JOIN albums al ON al.id=s.album_id
  LEFT JOIN artists ar ON ar.id=s.artist_id
  LEFT JOIN users ab ON ab.id=ps.added_by
  WHERE ps.playlist_id=?
  ORDER BY ps.position ASC`;

/** Loads a playlist the user may see, or answers 404 (also for private playlists of others). */
function loadPlaylist(req, res) {
  const db = getDB();
  const pl = db.prepare('SELECT * FROM playlists WHERE id=?').get(req.params.id);
  const access = sharing.accessOf(db, pl, req.user.id);
  if (!pl || !access.canView) { res.status(404).json({ error: 'Playlist nicht gefunden' }); return null; }
  return { db, pl, access };
}

/** Like loadPlaylist, but the user must be allowed to change the songs. */
function loadEditablePlaylist(req, res) {
  const r = loadPlaylist(req, res);
  if (!r) return null;
  const generated = sharing.isGenerated(r.pl);
  // cumu keeps its own playlists up to date (isSystemSync), nobody edits them by hand
  if (generated && !(req.body && req.body.isSystemSync && r.access.role === 'owner')) {
    res.status(403).json({ error: 'Cumu-erstellte Playlisten können nicht bearbeitet werden' });
    return null;
  }
  if (!generated && !r.access.canEdit) {
    res.status(403).json({ error: 'Du darfst diese Playlist nicht bearbeiten' });
    return null;
  }
  return r;
}

function requireOwner(req, res) {
  const r = loadPlaylist(req, res);
  if (!r) return null;
  if (r.access.role !== 'owner') { res.status(403).json({ error: 'Nur der Ersteller kann das ändern' }); return null; }
  return r;
}

router.get('/playlists', requireAuth, (req, res) => {
  const db = getDB();
  const songsStmt = db.prepare(PLAYLIST_SONGS_SQL);
  const playlists = sharing.libraryPlaylistRows(db, req.user.id).map(pl => ({
    ...sharing.decorate(db, pl, req.user.id),
    is_generated: isGeneratedPlaylist(pl),
    songs: songsStmt.all(pl.id),
  }));
  res.json(playlists);
});

router.post('/playlists', requireAuth, (req, res) => {
  const db = getDB();
  const { name, description, is_generated } = req.body;
  if (!name) return res.status(400).json({ error: 'Name required' });
  const id = uuidv4();
  const isGen = (is_generated === 1 || is_generated === true || (description && description.includes('[dynamic:'))) ? 1 : 0;
  // New playlists are always private; sharing is set afterwards
  db.prepare("INSERT INTO playlists (id, name, user_id, description, is_generated, visibility, updated_at) VALUES (?, ?, ?, ?, ?, 'private', unixepoch())")
    .run(id, name, req.user.id, description || '', isGen);
  res.json({ id, name, description, is_generated: isGen, visibility: 'private' });
});

// Public playlists of other users (browse / search)
router.get('/playlists/discover', requireAuth, (req, res) => {
  const db = getDB();
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);
  const rows = sharing.discoverPublic(db, req.user.id, req.query.q, limit);
  const coverStmt = db.prepare(`SELECT COALESCE(al.cover, s.cover) AS cover FROM playlist_songs ps JOIN songs s ON s.id = ps.song_id
    LEFT JOIN albums al ON al.id = s.album_id WHERE ps.playlist_id = ? AND COALESCE(al.cover, s.cover) IS NOT NULL ORDER BY ps.position LIMIT 1`);
  const savedStmt = db.prepare('SELECT 1 FROM playlist_saves WHERE user_id = ? AND playlist_id = ?');
  res.json(rows.map(pl => ({
    ...pl,
    owner_id: pl.user_id,
    is_generated: 0,
    access: 'public',
    is_owner: 0,
    can_edit: 0,
    saved: savedStmt.get(req.user.id, pl.id) ? 1 : 0,
    cover: pl.cover || coverStmt.get(pl.id)?.cover || null,
  })));
});

router.get('/playlists/:id', requireAuth, (req, res) => {
  const r = loadPlaylist(req, res);
  if (!r) return;
  const { db, pl, access } = r;
  const songs = db.prepare(PLAYLIST_SONGS_SQL).all(pl.id);
  res.json({
    ...sharing.decorate(db, pl, req.user.id, access),
    is_generated: isGeneratedPlaylist(pl),
    songs,
    members: sharing.members(db, pl.id),
  });
});

// Rename / describe / change visibility (owner only)
router.put('/playlists/:id', requireAuth, (req, res) => {
  const r = requireOwner(req, res);
  if (!r) return;
  const { db, pl } = r;
  const { name, description, visibility } = req.body || {};
  if (visibility !== undefined) {
    if (!sharing.VISIBILITIES.includes(visibility)) return res.status(400).json({ error: 'Ungültige Sichtbarkeit' });
    if (visibility !== 'private' && sharing.isGenerated(pl)) return res.status(400).json({ error: 'Cumu-Playlists bleiben privat' });
  }
  if (name !== undefined && !String(name).trim()) return res.status(400).json({ error: 'Name required' });
  db.prepare('UPDATE playlists SET name = COALESCE(?, name), description = COALESCE(?, description), visibility = COALESCE(?, visibility), updated_at = unixepoch() WHERE id = ?')
    .run(name !== undefined ? String(name).trim() : null, description !== undefined ? String(description) : null, visibility || null, pl.id);
  const updated = db.prepare('SELECT * FROM playlists WHERE id = ?').get(pl.id);
  res.json({ success: true, playlist: { ...sharing.decorate(db, updated, req.user.id), members: sharing.members(db, pl.id) } });
});

router.post('/playlists/:id/songs', requireAuth, (req, res) => {
  const r = loadEditablePlaylist(req, res);
  if (!r) return;
  const { db, pl } = r;
  const { songId } = req.body;
  const maxPos = db.prepare('SELECT MAX(position) as mp FROM playlist_songs WHERE playlist_id=?').get(pl.id);
  const pos = (maxPos?.mp || 0) + 1;
  try {
    db.prepare('INSERT OR IGNORE INTO playlist_songs (playlist_id, song_id, position, added_by) VALUES (?, ?, ?, ?)').run(pl.id, songId, pos, req.user.id);
    sharing.touch(db, pl.id);
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

router.post('/playlists/:id/sync-songs', requireAuth, (req, res) => {
  const r = loadEditablePlaylist(req, res);
  if (!r) return;
  const { db, pl } = r;
  const { songIds } = req.body;
  if (!Array.isArray(songIds)) return res.status(400).json({ error: 'songIds must be an array' });
  // Keep who added which song when the list is only reordered
  const addedBy = new Map(db.prepare('SELECT song_id, added_by, added_at FROM playlist_songs WHERE playlist_id=?').all(pl.id).map(x => [x.song_id, x]));
  const stmt = db.prepare('INSERT OR IGNORE INTO playlist_songs (playlist_id, song_id, position, added_by, added_at) VALUES (?, ?, ?, ?, ?)');
  db.transaction((ids) => {
    db.prepare('DELETE FROM playlist_songs WHERE playlist_id=?').run(pl.id);
    ids.forEach((sid, idx) => {
      const old = addedBy.get(sid);
      stmt.run(pl.id, sid, idx + 1, old ? old.added_by : req.user.id, old ? old.added_at : Math.floor(Date.now() / 1000));
    });
  })(songIds);
  sharing.touch(db, pl.id);
  res.json({ success: true, count: songIds.length });
});

router.delete('/playlists/:id/songs/:songId', requireAuth, (req, res) => {
  const r = loadEditablePlaylist(req, res);
  if (!r) return;
  r.db.prepare('DELETE FROM playlist_songs WHERE playlist_id=? AND song_id=?').run(r.pl.id, req.params.songId);
  sharing.touch(r.db, r.pl.id);
  res.json({ success: true });
});

// Owner: deletes the playlist. Everyone else: removes it from their library
// (leaves a shared playlist / unsaves a public one).
router.delete('/playlists/:id', requireAuth, (req, res) => {
  const db = getDB();
  const pl = db.prepare('SELECT * FROM playlists WHERE id=?').get(req.params.id);
  if (!pl) return res.json({ success: true });
  if (pl.user_id === req.user.id) {
    db.prepare('DELETE FROM playlist_songs WHERE playlist_id=?').run(pl.id);
    sharing.forgetPlaylist(db, pl.id);
    db.prepare('DELETE FROM playlists WHERE id=? AND user_id=?').run(pl.id, req.user.id);
    return res.json({ success: true, deleted: true });
  }
  db.prepare('DELETE FROM playlist_members WHERE playlist_id=? AND user_id=?').run(pl.id, req.user.id);
  db.prepare('DELETE FROM playlist_saves WHERE playlist_id=? AND user_id=?').run(pl.id, req.user.id);
  res.json({ success: true, removed: true });
});

// Save a public (or shared) playlist to the own library
router.put('/playlists/:id/save', requireAuth, (req, res) => {
  const r = loadPlaylist(req, res);
  if (!r) return;
  if (r.access.role === 'owner') return res.json({ success: true, saved: false });
  r.db.prepare('INSERT OR IGNORE INTO playlist_saves (user_id, playlist_id) VALUES (?, ?)').run(req.user.id, r.pl.id);
  res.json({ success: true, saved: true });
});

router.delete('/playlists/:id/save', requireAuth, (req, res) => {
  getDB().prepare('DELETE FROM playlist_saves WHERE user_id = ? AND playlist_id = ?').run(req.user.id, req.params.id);
  res.json({ success: true, saved: false });
});

// ── Playlist members (shared playlists) ────────────────────────────────────
router.get('/playlists/:id/members', requireAuth, (req, res) => {
  const r = loadPlaylist(req, res);
  if (!r) return;
  res.json(sharing.members(r.db, r.pl.id));
});

// Body: { username, canEdit? } — invites a user of this instance by name
router.post('/playlists/:id/members', requireAuth, (req, res) => {
  const r = requireOwner(req, res);
  if (!r) return;
  const { db, pl } = r;
  if (sharing.isGenerated(pl)) return res.status(400).json({ error: 'Cumu-Playlists bleiben privat' });
  const username = String((req.body && req.body.username) || '').trim();
  if (!username) return res.status(400).json({ error: 'Benutzername fehlt' });
  const user = social.userByName(db, username);
  if (!user || user.is_blocked) return res.status(404).json({ error: `Nutzer „${username}“ gibt es auf diesem Server nicht` });
  // Privacy: the user may not accept invitations (or blocked the owner)
  const why = social.refusal(db, req.user.id, user, 'invite');
  if (why) return res.status(user.id === req.user.id ? 400 : 403).json({ error: why });
  // The invited person has to accept first (social page); an accepted member only gets new rights
  db.prepare(`INSERT INTO playlist_members (playlist_id, user_id, can_edit, added_by, status) VALUES (?, ?, ?, ?, 'pending')
    ON CONFLICT(playlist_id, user_id) DO UPDATE SET can_edit = excluded.can_edit`)
    .run(pl.id, user.id, req.body.canEdit ? 1 : 0, req.user.id);
  // Inviting someone into a private playlist makes it shared
  if ((pl.visibility || 'private') === 'private') db.prepare("UPDATE playlists SET visibility = 'shared' WHERE id = ?").run(pl.id);
  sharing.touch(db, pl.id);
  const updated = db.prepare('SELECT * FROM playlists WHERE id = ?').get(pl.id);
  try {
    require('../websocket').pushToUser(user.id, {
      type: 'invitation_received', kind: 'playlist', playlistId: pl.id, title: pl.name,
      from_username: db.prepare('SELECT username FROM users WHERE id = ?').get(req.user.id)?.username,
      count: social.socialCount(db, user.id),
    });
  } catch (_) {}
  res.json({ success: true, visibility: updated.visibility, members: sharing.members(db, pl.id) });
});

// The invited user accepts / declines (social page)
router.post('/playlists/:id/invitation', requireAuth, (req, res) => {
  const db = getDB();
  if (!sharing.acceptInvitation(db, req.params.id, req.user.id)) return res.status(404).json({ error: 'Keine offene Einladung' });
  res.json({ success: true, count: social.socialCount(db, req.user.id) });
});

router.delete('/playlists/:id/invitation', requireAuth, (req, res) => {
  const db = getDB();
  sharing.declineInvitation(db, req.params.id, req.user.id);
  res.json({ success: true, count: social.socialCount(db, req.user.id) });
});

// Body: { canEdit }
router.put('/playlists/:id/members/:userId', requireAuth, (req, res) => {
  const r = requireOwner(req, res);
  if (!r) return;
  r.db.prepare('UPDATE playlist_members SET can_edit = ? WHERE playlist_id = ? AND user_id = ?')
    .run(req.body && req.body.canEdit ? 1 : 0, r.pl.id, req.params.userId);
  res.json({ success: true, members: sharing.members(r.db, r.pl.id) });
});

// Owner removes a member; a member removes themselves ("me" works too)
router.delete('/playlists/:id/members/:userId', requireAuth, (req, res) => {
  const db = getDB();
  const pl = db.prepare('SELECT * FROM playlists WHERE id=?').get(req.params.id);
  if (!pl) return res.status(404).json({ error: 'Playlist nicht gefunden' });
  const target = req.params.userId === 'me' ? req.user.id : req.params.userId;
  if (pl.user_id !== req.user.id && target !== req.user.id) return res.status(403).json({ error: 'Nur der Ersteller kann das ändern' });
  db.prepare('DELETE FROM playlist_members WHERE playlist_id = ? AND user_id = ?').run(pl.id, target);
  res.json({ success: true, members: sharing.members(db, pl.id) });
});

// ── Library ────────────────────────────────────────────────────────────────
router.get('/library', requireAuth, (req, res) => {
  const db = getDB();
  const userId = req.user.id;
  const songs     = db.prepare(`SELECT s.*, al.title as album_title, al.cover, ar.name as artist_name FROM library l JOIN songs s ON s.id=l.song_id LEFT JOIN albums al ON al.id=s.album_id LEFT JOIN artists ar ON ar.id=s.artist_id WHERE l.user_id=? AND l.song_id IS NOT NULL`).all(userId);
  const albums    = db.prepare(`SELECT al.*, ar.name as artist_name FROM library l JOIN albums al ON al.id=l.album_id LEFT JOIN artists ar ON ar.id=al.artist_id WHERE l.user_id=? AND l.album_id IS NOT NULL`).all(userId);
  const rawPlaylists = sharing.libraryPlaylistRows(db, userId);
  const playlists = rawPlaylists.map(pl => {
    pl = sharing.decorate(db, pl, userId);
    const is_generated = (pl.is_generated === 1 || (pl.description && pl.description.includes('[dynamic:'))) ? 1 : 0;
    const plSongs = db.prepare(`
      SELECT s.*, al.title as album_title, al.cover, ar.name as artist_name
      FROM playlist_songs ps
      JOIN songs s ON s.id=ps.song_id
      LEFT JOIN albums al ON al.id=s.album_id
      LEFT JOIN artists ar ON ar.id=s.artist_id
      WHERE ps.playlist_id=?
      ORDER BY ps.position ASC
    `).all(pl.id);
    return { ...pl, is_generated, songs: plSongs };
  });
  res.json({ songs, albums, playlists });
});

router.post('/library/song', requireAuth, (req, res) => {
  const db = getDB();
  const { songId } = req.body;
  try {
    db.prepare('INSERT OR IGNORE INTO library (user_id, song_id) VALUES (?, ?)').run(req.user.id, songId);
    res.json({ success: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ── Library overview (app) ─────────────────────────────────────────────────
// One light request for the app's library tab: every playlist (as summary),
// only the albums and artists heard in the last 3 months, the favourites
// and the items pinned in the web app.
router.get('/library/overview', requireAuth, (req, res) => {
  const db = getDB();
  const userId = req.user.id;
  const since = Math.floor(Date.now() / 1000) - 90 * 24 * 3600;

  const albums = db.prepare(`
    SELECT al.*, ar.name as artist_name, r.last_played, r.plays,
      (SELECT COUNT(*) FROM songs x WHERE x.album_id = al.id) as song_count
    FROM (
      SELECT s.album_id, MAX(ph.played_at) AS last_played, COUNT(*) AS plays
      FROM play_history ph
      JOIN songs s ON s.id = ph.song_id
      WHERE ph.user_id = ? AND ph.played_at >= ? AND s.album_id IS NOT NULL AND ${musicOnly('s')}
      GROUP BY s.album_id
    ) r
    JOIN albums al ON al.id = r.album_id
    LEFT JOIN artists ar ON ar.id = al.artist_id
    ORDER BY r.last_played DESC
  `).all(userId, since);

  // Same rule as the albums: only artists heard in the last 3 months
  const artists = db.prepare(`
    SELECT ar.*, r.last_played, r.plays,
      (SELECT COUNT(*) FROM songs x WHERE x.artist_id = ar.id) as song_count,
      (SELECT COUNT(*) FROM albums al WHERE al.artist_id = ar.id) as album_count
    FROM (
      SELECT s.artist_id, MAX(ph.played_at) AS last_played, COUNT(*) AS plays
      FROM play_history ph
      JOIN songs s ON s.id = ph.song_id
      WHERE ph.user_id = ? AND ph.played_at >= ? AND s.artist_id IS NOT NULL AND ${musicOnly('s')}
      GROUP BY s.artist_id
    ) r
    JOIN artists ar ON ar.id = r.artist_id
    ORDER BY r.last_played DESC
  `).all(userId, since);

  const extra = readExtraSettings(db, userId);
  const pinned = Array.isArray(extra.pinnedItems) ? extra.pinnedItems.filter(k => typeof k === 'string') : [];
  res.json({
    playlists: playlistSummaries(db, userId),
    albums,
    artists,
    favorites: readFavorites(db, userId),
    showFavorites: extra.showFavorites !== false,
    pinned,
    inboxUnread: social.unreadCount(db, userId),
    audiobookCount: db.prepare('SELECT COUNT(DISTINCT COALESCE(album_id, id)) AS n FROM songs WHERE is_audiobook = 1').get().n,
  });
});

// ── Favourites ─────────────────────────────────────────────────────────────
// Stored in the synced user settings (extra_settings.favorites), the same
// place the web app keeps them, so both show the same list.
function favoriteSongs(db, ids) {
  const stmt = db.prepare(`SELECT s.*, al.title as album_title, al.cover, ar.name as artist_name FROM songs s LEFT JOIN albums al ON al.id=s.album_id LEFT JOIN artists ar ON ar.id=s.artist_id WHERE s.id=?`);
  const seen = new Set();
  const songs = [];
  for (const id of ids) {
    let song = stmt.get(id);
    if (!song) {
      const alias = resolveSongAlias(db, id);
      if (alias) song = stmt.get(alias);
    }
    if (song && !seen.has(song.id)) { seen.add(song.id); songs.push(song); }
  }
  return songs;
}

router.get('/favorites', requireAuth, (req, res) => {
  const db = getDB();
  let ids = readFavorites(db, req.user.id);
  const songs = favoriteSongs(db, ids);
  // Merged duplicates: store the id of the kept song. Ids that are no song
  // (e.g. podcast episodes favourited in the web app) stay untouched.
  const exists = db.prepare('SELECT 1 FROM songs WHERE id = ?');
  const current = [...new Set(ids.map(id => (exists.get(id) ? id : resolveSongAlias(db, id) || id)))];
  if (current.length !== ids.length || current.some((id, i) => id !== ids[i])) {
    writeFavorites(db, req.user.id, current);
    ids = current;
  }
  res.json({ ids, songs });
});

router.put('/favorites/:songId', requireAuth, (req, res) => {
  const db = getDB();
  const ids = readFavorites(db, req.user.id).filter(id => id !== req.params.songId);
  ids.push(req.params.songId);
  writeFavorites(db, req.user.id, ids);
  res.json({ success: true, ids });
});

router.delete('/favorites/:songId', requireAuth, (req, res) => {
  const db = getDB();
  const ids = readFavorites(db, req.user.id).filter(id => id !== req.params.songId);
  writeFavorites(db, req.user.id, ids);
  res.json({ success: true, ids });
});

// ── Autoplay ───────────────────────────────────────────────────────────────
// When the queue is over, the players continue with similar music.
// GET /api/radio?seeds=<id,id,...>&exclude=<id,...>&limit=20
// Music only: audiobook chapters are never chosen.
router.get('/radio', requireAuth, (req, res) => {
  const db = getDB();
  const list = (v) => String(v || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 500);
  const seedIds = list(req.query.seeds || req.query.seed).slice(-10);
  const exclude = new Set([...list(req.query.exclude), ...seedIds]);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);

  const seedStmt = db.prepare('SELECT id, artist_id, album_id, genre, year FROM songs WHERE id = ?');
  const seeds = seedIds.map(id => seedStmt.get(id)).filter(Boolean);
  // Recent seeds weigh more
  const artistW = new Map(), genreW = new Map(), albumW = new Map();
  seeds.forEach((sd, i) => {
    const w = 1 + i / Math.max(seeds.length, 1);
    if (sd.artist_id) artistW.set(sd.artist_id, (artistW.get(sd.artist_id) || 0) + w);
    if (sd.genre) genreW.set(sd.genre.trim().toLowerCase(), (genreW.get(sd.genre.trim().toLowerCase()) || 0) + w);
    if (sd.album_id) albumW.set(sd.album_id, (albumW.get(sd.album_id) || 0) + w);
  });
  const years = seeds.map(sd => sd.year).filter(Boolean);
  const avgYear = years.length ? years.reduce((a, b) => a + b, 0) / years.length : null;

  // Songs the user heard recently are pushed back, so autoplay feels fresh
  const recent = new Set(db.prepare(`SELECT DISTINCT song_id FROM play_history WHERE user_id = ? AND played_at >= ?`)
    .all(req.user.id, Math.floor(Date.now() / 1000) - 3 * 3600).map(r => r.song_id));

  const rows = db.prepare(`SELECT s.id, s.artist_id, s.album_id, s.genre, s.year, s.play_count FROM songs s WHERE ${musicOnly('s')}`).all();
  const scored = [];
  for (const r of rows) {
    if (exclude.has(r.id)) continue;
    let score = Math.random() * 2;
    score += (artistW.get(r.artist_id) || 0) * 2.2;
    score += (genreW.get((r.genre || '').trim().toLowerCase()) || 0) * 2;
    score += (albumW.get(r.album_id) || 0) * 0.6;
    if (avgYear && r.year) score += Math.max(0, 1 - Math.abs(r.year - avgYear) / 15);
    score += Math.log10((r.play_count || 0) + 1) * 0.4;
    if (recent.has(r.id)) score -= 3;
    scored.push({ r, score });
  }
  scored.sort((a, b) => b.score - a.score);

  // Variety: at most 3 songs per artist, 2 per album, no artist twice in a row
  const perArtist = new Map(), perAlbum = new Map();
  const picked = [];
  for (const { r } of scored) {
    if (picked.length >= limit) break;
    const a = r.artist_id || r.id, al = r.album_id || r.id;
    if ((perArtist.get(a) || 0) >= 3 || (perAlbum.get(al) || 0) >= 2) continue;
    if (picked.length && picked[picked.length - 1].artist_id === r.artist_id && r.artist_id) continue;
    perArtist.set(a, (perArtist.get(a) || 0) + 1);
    perAlbum.set(al, (perAlbum.get(al) || 0) + 1);
    picked.push(r);
  }
  if (!picked.length) return res.json({ songs: [] });
  const full = db.prepare(`SELECT s.*, al.title as album_title, COALESCE(al.cover, s.cover) as cover, ar.name as artist_name
    FROM songs s LEFT JOIN albums al ON al.id = s.album_id LEFT JOIN artists ar ON ar.id = s.artist_id
    WHERE s.id IN (${picked.map(() => '?').join(',')})`).all(...picked.map(p => p.id));
  const byId = new Map(full.map(x => [x.id, { ...x, autoplay: 1 }]));
  res.json({ songs: picked.map(p => byId.get(p.id)).filter(Boolean) });
});

// ── Audiobooks ─────────────────────────────────────────────────────────────
router.get('/audiobooks', requireAuth, (req, res) => {
  const db = getDB();
  const books = audiobooks.listBooks(db, req.user.id);
  res.json({ books, continue: audiobooks.continueListening(books) });
});

router.get('/audiobooks/:id', requireAuth, (req, res) => {
  const book = audiobooks.getBook(getDB(), req.params.id, req.user.id);
  if (!book) return res.status(404).json({ error: 'Not found' });
  res.json(book);
});

// Body: { songId, position (seconds), finished? }
router.put('/audiobooks/:id/progress', requireAuth, (req, res) => {
  const { songId, position, finished } = req.body || {};
  if (!songId) return res.status(400).json({ error: 'songId required' });
  const progress = audiobooks.saveProgress(getDB(), req.user.id, req.params.id, songId, position, finished === true);
  if (!progress) return res.status(404).json({ error: 'Chapter not in this book' });
  res.json({ success: true, progress });
});

router.delete('/audiobooks/:id/progress', requireAuth, (req, res) => {
  audiobooks.clearProgress(getDB(), req.user.id, req.params.id);
  res.json({ success: true });
});

// ── Upload Endpoint ─────────────────────────────────────────────────────────
const adminRoutes = require('./admin');
router.post('/upload', requireAdmin, adminRoutes.handleUpload, adminRoutes.processUpload);

module.exports = router;
