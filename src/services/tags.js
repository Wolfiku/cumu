/**
 * src/services/tags.js
 * Reads what an audio file says about itself: tags, MusicBrainz ids, ISRC,
 * and (without tags) what its name says.
 */

'use strict';

const path = require('path');
const mm   = require('music-metadata');

/**
 * music-metadata cuts ID3v2.3 artists at "/" ("AC/DC" -> "AC", "DC"). The
 * original text is put back together; whether it names several artists is
 * decided later by MusicBrainz, not by a separator.
 */
function id3v23Text(meta, frame) {
  const values = (meta.native?.['ID3v2.3'] || []).filter(t => t.id === frame).map(t => t.value).filter(v => typeof v === 'string');
  return values.length > 1 ? values.join('/') : null;
}

const firstOf = v => (Array.isArray(v) ? v[0] : v) || null;

/** Reads a file's tags. Fields that are missing are null; never throws. */
async function readTags(filePath) {
  try {
    const meta = await mm.parseFile(filePath, { duration: true });
    const c = meta.common || {};
    const slashArtist = id3v23Text(meta, 'TPE1');
    const artist = slashArtist || c.artist || null;
    const albumArtist = id3v23Text(meta, 'TPE2') || c.albumartist || null;
    return {
      title:       c.title?.trim() || null,
      artist:      artist || albumArtist,
      // Several artists only when the file itself lists them separately
      artistList:  !slashArtist && c.artists?.length > 1 ? c.artists : null,
      albumArtist,
      album:       c.album?.trim() || null,
      year:        c.year || null,
      genre:       firstOf(c.genre),
      track:       c.track?.no || null,
      disc:        c.disk?.no || null,
      duration:    Math.round(meta.format.duration || 0),
      codec:       meta.format.codec || null,
      isrc:        firstOf(c.isrc),
      recordingId: firstOf(c.musicbrainz_recordingid),
      picture:     c.picture?.length ? c.picture[0] : null,
    };
  } catch {
    return {
      unreadable: true, title: null, artist: null, artistList: null, albumArtist: null, album: null, year: null,
      genre: null, track: null, disc: null, duration: 0, codec: null, isrc: null, recordingId: null, picture: null,
    };
  }
}

// Names that say nothing about the song: ids and hashes, "Track 01",
// "AudioTrack 3", "Unknown"
function isJunkName(name) {
  const s = String(name || '').trim();
  if (!s) return true;
  if (/^[0-9a-f]{8}-?([0-9a-f]{4}-?){3}[0-9a-f]{12}$/i.test(s)) return true;
  if (/^(?=.*\d)[0-9a-f]{12,}$/i.test(s)) return true;
  if (/^(audio[\s_-]?)?(track|titel|title|untitled)[\s_#.-]*\d*$/i.test(s)) return true;
  return /^unknown( artist| title| album)?$|^(unbekannter? (künstler|titel|interpret)|various artists)$/i.test(s);
}

/** "03 - Rammstein - Du hast.mp3" -> { artist: 'Rammstein', title: 'Du hast' } */
function parseFileName(fileName) {
  let base = path.basename(String(fileName || '')).replace(/\.[a-z0-9]{2,5}$/i, '');
  if (isJunkName(base)) return { title: null, artist: null };
  if (!/\s/.test(base)) base = base.replace(/_/g, ' ');
  base = base.replace(/^\d{1,3}\s*[-._)]\s*(?=\S)|^\d{2}\s+(?=\S)/, '').replace(/\s+/g, ' ').trim();
  const parts = base.split(/\s+[-–—]\s+/).map(p => p.trim()).filter(Boolean);
  if (parts.length === 3 && /^\d{1,3}$/.test(parts[1])) parts.splice(1, 1); // "Artist - 03 - Title"
  if (parts.length === 2) return { artist: parts[0], title: parts[1] };
  return { artist: null, title: base || null };
}

module.exports = { readTags, isJunkName, parseFileName };
