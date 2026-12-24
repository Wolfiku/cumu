/**
 * src/services/matching.js
 * Finds out which recording a file is. Only says so when there is proof;
 * everything else becomes a list of suggestions for the admin.
 *
 *   1. MusicBrainz id or ISRC in the file, confirmed by title or length
 *   2. sound (AcoustID), confirmed by the file's title and artist. Without
 *      usable tags the sound alone decides, but only when it is unambiguous.
 *   3. text search: title, artist, version and length must all agree
 *   4. Mistral AI (optional) only proposes what to search for. What comes out
 *      is a suggestion, never applied on its own.
 *
 * identify() reads and asks, but changes nothing in the library.
 */

'use strict';

const { getConfig } = require('../db');
const { readTags, isJunkName, parseFileName } = require('./tags');
const acoustid = require('./acoustid');
const mb = require('./musicbrainz');
const { correctTrackInfo } = require('./mistral');

const MIN_SOUND_SCORE       = 0.8;  // below, AcoustID's hit isn't the same recording
const SOUND_ALONE_SCORE     = 0.9;  // without tags to confirm it
const SOUND_ALONE_SHARE     = 0.8;  // share of links that name the same song
const MAX_DURATION_DIFF_S   = 10;
const MAX_SUGGESTIONS       = 6;

let keyRefusedAt = 0; // a refused key is not tried for every single song

/** What the file (or its name) says the song is. source: 'tags' | 'filename' */
function readHints(tags, song) {
  const title = isJunkName(tags.title) ? null : tags.title;
  const artist = isJunkName(tags.artist) ? null : tags.artist;
  if (title && artist) return { title, artist, source: 'tags' };
  const name = parseFileName(song.original_name || song.filename);
  if (title) {
    // "Rammstein - Du hast" as title of an otherwise untagged file
    const split = parseFileName(`${title}.mp3`);
    return split.artist && !artist ? { ...split, source: 'filename' } : { title, artist: artist || name.artist, source: 'filename' };
  }
  return { title: name.title, artist: artist || name.artist, source: 'filename' };
}

const near = (a, b, max = MAX_DURATION_DIFF_S) => !a || !b || Math.abs(a - b) <= max;

function suggestion(rec, extra = {}) {
  return {
    recordingId: rec.id, title: rec.title, artist: mb.creditText(rec.credits),
    duration: rec.duration ? Math.round(rec.duration) : null, info: rec.disambiguation || null, ...extra,
  };
}

const matched = (recording, source) => ({ status: 'matched', source, recording });

async function byFileId(tags, hints, duration) {
  if (tags.recordingId) {
    const rec = await mb.getRecording(tags.recordingId);
    if (rec && near(rec.duration, duration) && (!hints.title || hints.source !== 'tags' || mb.sameName(rec.title, hints.title))) {
      return matched(rec, 'MusicBrainz-ID der Datei');
    }
  }
  if (tags.isrc) {
    const recs = (await mb.getRecordingsByIsrc(tags.isrc))
      .filter(r => near(r.duration, duration) && (!hints.title || mb.sameName(r.title, hints.title)) && (!hints.artist || mb.creditsMatch(r.credits, hints.artist)));
    const rec = await pickRecording(recs, hints, tags);
    if (rec) return matched(rec, 'ISRC der Datei');
  }
  return null;
}

/**
 * The best of several recordings of the same song: same version (live,
 * remix, ...), then one that is on the album the file names.
 */
async function pickRecording(recs, hints, tags) {
  if (!recs.length) return null;
  const own = new Set(mb.versionMarkers(`${hints.title || ''} ${mb.versionMarkers(tags.album).includes('live') ? 'live' : ''}`));
  const markers = r => new Set(mb.versionMarkers(`${r.title} ${r.disambiguation || ''}`));
  const versionDiff = r => { const m = markers(r); return [...own, ...m].filter(x => own.has(x) !== m.has(x)).length; };
  const exact = r => (hints.title && r.title.toLowerCase() === hints.title.toLowerCase() ? 0 : 1);
  const sorted = [...recs].sort((a, b) => versionDiff(a) - versionDiff(b) || exact(a) - exact(b) || (b.sources || 0) - (a.sources || 0));

  let first = null;
  for (const candidate of sorted.slice(0, tags.album ? 4 : 1)) {
    const rec = await mb.getRecording(candidate.id);
    if (!rec) continue;
    if (!tags.album || rec.releases.some(r => mb.sameName(r.title, tags.album))) return rec;
    first = first || rec;
  }
  return first;
}

/** Recordings by sound, or null when AcoustID can't be used right now. */
async function listen(file, duration) {
  if (!file || !acoustid.isEnabled() || Date.now() - keyRefusedAt < 10 * 60 * 1000) return null;
  const print = await acoustid.fingerprint(file);
  if (!print || !duration) return null;
  try {
    const found = await acoustid.lookup(print, duration);
    return found.filter(r => r.score >= MIN_SOUND_SCORE && near(r.duration, duration));
  } catch (err) {
    if (!(err instanceof acoustid.KeyError)) throw err;
    keyRefusedAt = Date.now();
    require('../db').log('error', 'metadata', `${err.message}. Lieder werden gerade nicht am Klang erkannt.`);
    return null;
  }
}

/** The one song nearly all links of the best sound match agree on, or []. */
function unambiguous(sound) {
  const best = sound.filter(r => r.score >= Math.max(SOUND_ALONE_SCORE, sound[0].score - 0.03));
  const groups = [];
  let total = 0;
  for (const rec of best) {
    total += rec.sources;
    const group = groups.find(g => mb.sameName(g[0].title, rec.title) && mb.sameName(g[0].credits[0].name, rec.credits[0].name));
    if (group) group.push(rec); else groups.push([rec]);
  }
  const weight = g => g.reduce((sum, r) => sum + r.sources, 0);
  groups.sort((a, b) => weight(b) - weight(a));
  return groups.length && weight(groups[0]) / total >= SOUND_ALONE_SHARE ? groups[0] : [];
}

function agreeWithHints(recs, { title, artist }) {
  const fits = (t, a) => recs.filter(r => (!t || mb.sameName(r.title, t)) && (!a || mb.creditsMatch(r.credits, a)));
  if (!title && !artist) return [];
  const hits = fits(title, artist);
  // "Title - Artist" file names
  return hits.length || !title || !artist ? hits : fits(artist, title);
}

async function identify(song, file) {
  const tags = file ? await readTags(file) : { unreadable: true };
  const duration = tags.duration || song.duration || 0;
  const hints = readHints(tags, song);
  const done = result => ({ suggestions: [], ...result, tags: { ...tags, picture: undefined, hints } });

  // 1. Ids in the file
  const ids = await byFileId(tags, hints, duration);
  if (ids) return done(ids);

  const byText = async () => {
    const found = await mb.findRecordings({ title: hints.title, artist: hints.artist, album: tags.album, duration });
    const rec = found.length ? await mb.getRecording(found[0].id) : null;
    return rec && matched(rec, 'MusicBrainz-Textsuche');
  };

  // 2. Sound
  const sound = await listen(file, duration);
  const suggestions = [];
  if (sound?.length) {
    const agreeing = agreeWithHints(sound, hints);
    const complete = hints.title && hints.artist;
    const alone = unambiguous(sound);
    let hits = [];
    if (agreeing.length && complete) hits = agreeing;
    // Only title or only artist known: that much must agree with the sound
    else if (agreeing.length) hits = agreeing.filter(r => alone.includes(r));
    // No usable tags; a file name that says something else counts less than the sound
    else if (hints.source === 'filename') hits = alone;
    const rec = await pickRecording(hits, hints, tags);
    if (rec) return done(matched(rec, 'Klang (AcoustID)'));
    // Same artist, but AcoustID's link names another title: the tags win when
    // MusicBrainz knows exactly that song with exactly that length
    if (complete && hints.source === 'tags' && duration && sound.some(r => mb.creditsMatch(r.credits, hints.artist))) {
      const text = await byText();
      if (text) return done(text);
    }
    suggestions.push(...sound.slice(0, MAX_SUGGESTIONS).map(r => suggestion(r, { score: Math.round(r.score * 100) })));
    return done({
      status: 'review', suggestions,
      reason: hints.source === 'tags'
        ? `Die Datei nennt „${hints.artist} – ${hints.title}“, klingt aber wie ein anderes Lied.`
        : 'Der Klang passt zu mehreren Liedern, und die Datei hat keine eindeutigen Angaben.',
    });
  }

  // 3. Text
  if (hints.title && hints.artist) {
    const text = await byText();
    if (text) return done(text);
    // Right song but another length or version: worth a look, not a match
    if (duration) {
      const loose = await mb.findRecordings({ title: hints.title.replace(/\s*[\(\[][^\)\]]*[\)\]]/g, ''), artist: hints.artist });
      suggestions.push(...loose.slice(0, MAX_SUGGESTIONS).map(r => suggestion(r)));
    }
  }

  // 4. AI: other spellings to search for
  const cfg = getConfig();
  if (!suggestions.length && cfg.enableAiCorrection === true && cfg.mistralApiKey && (hints.title || hints.artist)) {
    const ai = await correctTrackInfo({
      title: hints.title, artist: hints.artist, album: tags.album, filename: song.original_name || song.filename,
    }, cfg.mistralApiKey, cfg.aiModel);
    if (ai.status === 'match_found' && ai.title && ai.artist) {
      const found = await mb.findRecordings({ title: ai.title, artist: ai.artist, duration });
      suggestions.push(...found.slice(0, MAX_SUGGESTIONS).map(r => suggestion(r, { info: 'Vorschlag der KI' })));
    }
  }

  if (suggestions.length) return done({ status: 'review', suggestions, reason: 'Ähnliche Lieder gefunden, aber Länge oder Version passen nicht sicher.' });
  return done({
    status: 'unmatched',
    reason: hints.title && hints.artist
      ? `MusicBrainz kennt „${hints.artist} – ${hints.title}“ nicht.`
      : 'Die Datei nennt weder Titel noch Künstler, und der Klang wurde nicht erkannt.',
  });
}

module.exports = { identify, resetKeyState: () => { keyRefusedAt = 0; } };
