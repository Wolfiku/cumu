/**
 * src/services/albumMatch.js
 * Puts songs on albums, whole groups at a time instead of song by song.
 *
 * Songs that came together (one folder, one upload) and carry the same album
 * tag are one group and end up on one album. With recognized songs, that is
 * the MusicBrainz album most of them are on; its artist is the album's artist,
 * whoever sings along on single songs. Without album tags the group is matched
 * against the albums its songs have in common.
 *
 * planAlbums() only computes, applyAlbumPlan() writes.
 */

'use strict';

const path = require('path');
const { v4: uuidv4 } = require('uuid');
const { sameName, normalizeName, creditsMatch } = require('./musicbrainz');
const { artistIdForCredit, creditsFromTags } = require('./songArtists');

// "Lieder - EP", "Zuhause - Single" (iTunes) are called "Lieder", "Zuhause"
const albumName = title => String(title || '').replace(/\s+-\s+(single|ep)$/i, '').trim();
const sameAlbum = (a, b) => sameName(albumName(a), albumName(b));

const VARIOUS = { name: 'Various Artists', mbid: null };
const VARIOUS_MBID = '89ad4ac3-39f7-470e-963a-56509c546377';
const isVarious = credits => credits?.[0]?.mbid === VARIOUS_MBID;

/** Songs with the same key are looked at together. */
function groupKey(song, tags) {
  const dir = path.posix.dirname(String(song.filename || '').replace(/\\/g, '/'));
  const album = tags?.album ? normalizeName(albumName(tags.album)) || tags.album.toLowerCase() : '';
  const origin = dir !== '.' ? `dir:${dir}` : song.import_group ? `upload:${song.import_group}` : null;
  // The music root holds unrelated uploads: an album artist tag ties songs of
  // different uploads together, otherwise only one upload is a group
  if (!origin || (origin.startsWith('upload:') && album && tags.albumArtist)) {
    return album && tags?.albumArtist ? `album:${album}|${normalizeName(tags.albumArtist)}` : `${origin || `song:${song.id}`}|${album}`;
  }
  return `${origin}|${album}`;
}

// ── Choosing a release ───────────────────────────────────────────────────────

const isStudio = r => r.primary === 'Album' && !r.secondary.length;
const byDate = (a, b) => String(a || '9999').localeCompare(String(b || '9999'));

/** All albums (release groups) of the songs: which songs, which releases. */
function collectGroups(items) {
  const groups = new Map();
  for (const item of items) {
    for (const rel of item.recording?.releases || []) {
      if (!rel.groupId || (rel.status && rel.status !== 'Official')) continue;
      if (!groups.has(rel.groupId)) groups.set(rel.groupId, { id: rel.groupId, primary: rel.primary, secondary: rel.secondary, firstDate: rel.firstDate, credits: rel.credits, songs: new Map() });
      const songs = groups.get(rel.groupId).songs;
      if (!songs.has(item.id)) songs.set(item.id, []);
      songs.get(item.id).push(rel);
    }
  }
  return [...groups.values()];
}

/** The edition that holds most of the songs, at the places their tags say. */
function pickEdition(group, items) {
  const editions = new Map();
  for (const [songId, rels] of group.songs) {
    const tags = items.find(i => i.id === songId).tags;
    for (const rel of rels) {
      if (!editions.has(rel.id)) editions.set(rel.id, { rel, songs: 0, places: 0, name: 0 });
      const e = editions.get(rel.id);
      e.songs++;
      if (tags.track && rel.tracks.some(t => t.no === tags.track)) e.places++;
      if (tags.album && rel.title.toLowerCase() === albumName(tags.album).toLowerCase()) e.name = 1;
    }
  }
  return [...editions.values()].sort((a, b) => b.songs - a.songs || b.places - a.places || b.name - a.name || byDate(a.rel.date, b.rel.date))[0].rel;
}

function assignment(group, items, songIds) {
  const edition = pickEdition(group, items);
  const places = {};
  for (const id of group.songs.keys()) {
    const rels = group.songs.get(id);
    const track = (rels.find(r => r.id === edition.id) || rels[0]).tracks[0];
    if (track) places[id] = track;
  }
  const lead = edition.credits[0];
  return {
    songIds, places, title: edition.title, releaseId: edition.id, groupId: group.id,
    artist: isVarious(edition.credits) ? VARIOUS : lead ? { name: lead.name, credited: lead.credited, mbid: lead.mbid } : null,
    year: parseInt(String(group.firstDate || edition.date || '').slice(0, 4), 10) || null,
  };
}

const mainOf = item => item.recording?.credits[0]?.name || creditsFromTags(item.tags)[0]?.name || null;

/** Album artist without a MusicBrainz album: the tag, else who most songs are by. */
function tagAlbumArtist(items) {
  const counts = new Map();
  for (const item of items) {
    const main = mainOf(item);
    if (main) counts.set(main, (counts.get(main) || 0) + 1);
  }
  const [top, songs] = [...counts].sort((a, b) => b[1] - a[1])[0] || [];
  const tag = items.find(i => i.tags.albumArtist)?.tags.albumArtist;
  if (tag) {
    // "Adel Tawil & Mohammed" as album artist of songs by Adel Tawil
    const credit = items.map(i => i.recording?.credits).find(c => c?.length > 1 && creditsMatch(c, tag));
    if (credit && songs > items.length / 2 && creditsMatch([{ name: top, credited: top, join: '' }], tag)) return { name: top };
    return creditsFromTags({ artist: tag })[0];
  }
  if (!top) return null;
  return songs > items.length / 2 ? { name: top } : VARIOUS;
}

function planTagged(items) {
  const tag = items[0].tags.album;
  const artistTag = items.find(i => i.tags.albumArtist)?.tags.albumArtist;
  const ids = items.map(i => i.id);
  const fitting = collectGroups(items)
    .map(g => ({ ...g, songs: new Map([...g.songs].map(([id, rels]) => [id, rels.filter(r => sameAlbum(r.title, tag))]).filter(([, rels]) => rels.length)) }))
    .filter(g => g.songs.size);
  if (fitting.length) {
    // The tag's own words decide between "Lieder" and "Lieder (Live)"
    const exact = g => ([...g.songs.values()].flat().some(r => albumName(r.title).toLowerCase() === albumName(tag).toLowerCase()) ? 0 : 1);
    const artistFits = g => (!artistTag || creditsMatch(g.credits, artistTag) || (isVarious(g.credits) && /^(various|verschiedene|diverse|v\.?a\.?$)/i.test(artistTag)) ? 0 : 1);
    const ofSinger = g => (items.some(i => g.credits[0] && mainOf(i) && sameName(mainOf(i), g.credits[0].name)) ? 0 : 1);
    const best = fitting.sort((a, b) => b.songs.size - a.songs.size || artistFits(a) - artistFits(b) || exact(a) - exact(b)
      || (artistTag ? 0 : ofSinger(a) - ofSinger(b)) || (a.primary === 'Album' ? 0 : 1) - (b.primary === 'Album' ? 0 : 1) || byDate(a.firstDate, b.firstDate))[0];
    // One song that also is on an album of that name proves little for a group
    // whose other recognized songs are not on it
    const recognized = items.filter(i => i.recording).length;
    if (artistFits(best) === 0 && best.songs.size >= recognized / 2) return [assignment(best, items, ids)];
  }
  return [{ songIds: ids, places: {}, title: tag, artist: tagAlbumArtist(items), releaseId: null, groupId: null, year: null }];
}

function planUntagged(items) {
  const plans = [];
  let open = items.filter(i => i.recording);
  if (!open.length) return plans;
  const groups = () => collectGroups(open);

  // A whole album in one folder: nearly all songs, and nearly all of its tracks
  const total = g => Math.max(0, ...[...g.songs.values()].flat().flatMap(r => r.tracks).map(t => t.of || 0));
  const complete = groups()
    .filter(g => g.songs.size >= 4 && g.songs.size >= items.length * 0.9 && total(g) <= items.length * 1.25)
    .sort((a, b) => b.songs.size - a.songs.size || (isStudio(a) ? 0 : 1) - (isStudio(b) ? 0 : 1) || byDate(a.firstDate, b.firstDate))[0];
  if (complete) return [assignment(complete, items, items.map(i => i.id))];

  // Otherwise the artist's own albums, the one with most of the songs first.
  // Samplers never collect songs that merely happen to be on them.
  const kind = g => (isStudio(g) ? 0 : g.primary === 'EP' && !g.secondary.length ? 1 : g.primary === 'Single' && !g.secondary.length ? 2 : 3);
  while (open.length) {
    const own = groups().map(g => ({
      ...g, songs: new Map([...g.songs].filter(([id]) => {
        const main = open.find(i => i.id === id).recording.credits[0];
        return g.credits[0] && (g.credits[0].mbid ? g.credits[0].mbid === main?.mbid : sameName(g.credits[0].name, main?.name));
      })),
    })).filter(g => g.songs.size && kind(g) < 3);
    if (!own.length) break;
    const best = own.sort((a, b) => kind(a) - kind(b) || b.songs.size - a.songs.size || byDate(a.firstDate, b.firstDate))[0];
    plans.push(assignment(best, open, [...best.songs.keys()]));
    open = open.filter(i => !best.songs.has(i.id));
  }
  return plans;
}

/**
 * Albums for songs: [{ id, key, tags, recording }] -> [{ songIds, places,
 * title, artist, releaseId, groupId, year }]. Songs without an entry stay on
 * the album they are on.
 */
function planAlbums(items) {
  const byKey = new Map();
  for (const item of items) {
    if (!byKey.has(item.key)) byKey.set(item.key, []);
    byKey.get(item.key).push(item);
  }
  return [...byKey.values()].flatMap(group => (group[0].tags.album ? planTagged(group) : planUntagged(group)));
}

// ── Writing ──────────────────────────────────────────────────────────────────

/** The library's album for a plan: found, taken over or created. */
function findOrCreateAlbum(db, plan, artistId) {
  const conflicts = album => plan.groupId && album.mb_release_group_id && album.mb_release_group_id !== plan.groupId;
  if (plan.groupId) {
    const same = db.prepare('SELECT * FROM albums WHERE mb_release_group_id = ? AND COALESCE(is_audiobook, 0) = 0').all(plan.groupId).find(a => sameAlbum(a.title, plan.title));
    if (same) return same;
  }
  // An album the songs are on now keeps its id (saved albums, covers) when it
  // holds nothing else, or already is this album
  const marks = plan.songIds.map(() => '?').join(',');
  const current = db.prepare(`
    SELECT al.*, COUNT(*) AS here, (SELECT COUNT(*) FROM songs x WHERE x.album_id = al.id) AS total
    FROM songs s JOIN albums al ON al.id = s.album_id
    WHERE s.id IN (${marks}) AND COALESCE(al.is_audiobook, 0) = 0 GROUP BY al.id ORDER BY here DESC
  `).all(...plan.songIds);
  const reusable = current.find(a => sameAlbum(a.title, plan.title) && !conflicts(a) && (a.here === a.total || a.artist_id === artistId))
    || current.find(a => a.here === a.total);
  if (reusable) return reusable;
  const named = db.prepare('SELECT * FROM albums WHERE LOWER(TRIM(title)) = LOWER(TRIM(?)) AND artist_id IS ? AND COALESCE(is_audiobook, 0) = 0').all(plan.title, artistId);
  const free = named.find(a => !conflicts(a));
  if (free) return free;
  const id = uuidv4();
  db.prepare('INSERT INTO albums (id, title, artist_id) VALUES (?, ?, ?)').run(id, plan.title, artistId);
  return db.prepare('SELECT * FROM albums WHERE id = ?').get(id);
}

function applyAlbumPlan(db, plan) {
  // Albums a person edited keep their songs and names
  const marks = plan.songIds.map(() => '?').join(',');
  const songs = db.prepare(`
    SELECT s.id, s.album_id, s.track_number FROM songs s LEFT JOIN albums al ON al.id = s.album_id
    WHERE s.id IN (${marks}) AND COALESCE(al.is_user_edited, 0) = 0
  `).all(...plan.songIds);
  if (!songs.length || !plan.title) return;
  plan = { ...plan, songIds: songs.map(s => s.id) };

  const artistId = plan.artist ? artistIdForCredit(db, plan.artist) : null;
  const album = findOrCreateAlbum(db, plan, artistId);
  if (!album.is_user_edited) {
    // Taken over under another name: the old MusicBrainz match is void
    if (!sameAlbum(album.title, plan.title)) db.prepare('UPDATE albums SET mb_release_id = NULL, mb_release_group_id = NULL WHERE id = ?').run(album.id);
    db.prepare(`
      UPDATE albums SET title = ?, artist_id = COALESCE(?, artist_id), year = COALESCE(year, ?),
        mb_release_id = COALESCE(?, mb_release_id), mb_release_group_id = COALESCE(?, mb_release_group_id),
        cover_status = CASE WHEN cover IS NULL AND ? IS NOT NULL AND cover_status IS NOT 'removed' THEN NULL ELSE cover_status END
      WHERE id = ?
    `).run(plan.title, artistId, plan.year, plan.releaseId, plan.groupId, plan.groupId, album.id);
  }
  const place = db.prepare(`
    UPDATE songs SET album_id = ?, track_number = COALESCE(track_number, ?), disc_number = COALESCE(disc_number, ?), year = COALESCE(year, ?) WHERE id = ?
  `);
  for (const song of songs) {
    const at = plan.places[song.id];
    place.run(album.id, at?.no || null, at?.disc || null, plan.year, song.id);
  }

  // Albums that are empty now: who saved them has the new one, and a cover
  // that belongs to these songs moves along
  const { mergeAlbumInto } = require('./dedupe');
  for (const oldId of new Set(songs.map(s => s.album_id).filter(id => id && id !== album.id))) {
    if (db.prepare('SELECT 1 FROM songs WHERE album_id = ?').get(oldId)) continue;
    const old = db.prepare('SELECT * FROM albums WHERE id = ?').get(oldId);
    if (!old) continue;
    const oldCover = old.cover;
    if (!sameAlbum(old.title, plan.title)) {
      old.mb_release_id = old.mb_release_group_id = null;
      if (old.cover_status === 'found') old.cover = null; // the other title's picture
    }
    mergeAlbumInto(db, db.prepare('SELECT * FROM albums WHERE id = ?').get(album.id), old);
    if (oldCover && !old.cover) { try { require('./coverArt').deleteCoverIfUnused(db, oldCover); } catch {} }
  }
}

module.exports = { groupKey, planAlbums, applyAlbumPlan, sameAlbum };
