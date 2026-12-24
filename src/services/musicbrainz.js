/**
 * src/services/musicbrainz.js
 * MusicBrainz API Service.
 * Implements search with 1 request/second throttling and User-Agent compliance.
 */

'use strict';

const http = require('http');
const https = require('https');

// Another MusicBrainz server can answer instead (MUSICBRAINZ_URL), e.g. a
// mirror. Everything cumu asks MusicBrainz goes through this file.
const DEFAULT_URL = 'https://musicbrainz.org';
const BASE_URL = String(process.env.MUSICBRAINZ_URL || DEFAULT_URL).replace(/\/+$/, '');

const USER_AGENT = 'cumu/' + require('../../package.json').version + ' ( https://github.com/Wolfiku/cumu )';
let lastRequestTime = 0;

/**
 * MusicBrainz allows about one request per second. Requests are queued so that
 * concurrent lookups (scan, uploads, manual lookups) keep the spacing too.
 */
const MIN_REQUEST_GAP_MS = BASE_URL === DEFAULT_URL ? 1100 : 20;
let requestQueue = Promise.resolve();

function enforceRateLimit() {
  const turn = requestQueue.then(async () => {
    const wait = lastRequestTime + MIN_REQUEST_GAP_MS - Date.now();
    if (wait > 0) await new Promise(res => setTimeout(res, wait));
    lastRequestTime = Date.now();
  });
  requestQueue = turn.catch(() => {});
  return turn;
}

/**
 * Cleans string for Lucene query formatting.
 */
function cleanQueryTerm(term) {
  if (!term) return '';
  return term.replace(/[\!\?\+\-\&\|\\^\~\*\:\"\/\[\]\(\)\{\}]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Performs HTTPS GET request to MusicBrainz API.
 * Resolves with { status, body }; rejects on network errors.
 */
function requestJson(urlStr) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const options = {
      hostname: url.hostname,
      port: url.port || undefined,
      path: url.pathname + url.search,
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'application/json'
      },
      timeout: 15000
    };
    const req = (url.protocol === 'http:' ? http : https).get(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(data); } catch {}
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

const RETRY_DELAYS_MS = [2000, 5000, 10000, 20000];

/**
 * Rate-limited GET with retries. Returns the parsed body, or null when
 * MusicBrainz answers with a client error. Throws when MusicBrainz stays
 * unreachable or overloaded, so callers can tell "not found" from "failed".
 */
async function fetchJson(urlStr) {
  for (let attempt = 0; ; attempt++) {
    await enforceRateLimit();
    let failure;
    try {
      const { status, body } = await requestJson(urlStr);
      if (status >= 200 && status < 300) return body;
      if (status !== 429 && status < 500) return null;
      failure = `HTTP ${status}`;
    } catch (err) {
      failure = err.message;
    }
    if (attempt >= RETRY_DELAYS_MS.length) {
      throw new Error(`MusicBrainz not reachable (${failure})`);
    }
    await new Promise(res => setTimeout(res, RETRY_DELAYS_MS[attempt]));
  }
}

// ── Match verification ───────────────────────────────────────────────────────
// The search returns covers, remixes and parodies next to the original, often
// with a high score. A result is only used when title and artist agree with the
// song (and its length, when both are known). Anything less certain counts as
// "no match": wrong metadata would overwrite correct tags.

const MAX_DURATION_DIFF_S = 7;

// Lowercase, without accents, bracketed suffixes ("(Remastered)", "[Live]"),
// featured artists and punctuation
function normalizeName(str) {
  const plain = String(str || '')
    .normalize('NFKD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/ß/g, 'ss')
    .replace(/\b(pt|teil)\b\.?(?=\s*(\d|[ivx]+\b))/g, 'part');
  // "(Part 2)" is a different song than "(Part 1)", so that stays
  const unbracketed = plain.replace(/\s*[\(\[]([^\)\]]*)[\)\]]/g, (all, inner) => (/\b(part|vol|volume)\b/.test(inner) ? ` ${inner} ` : ' '));
  return (unbracketed.trim() ? unbracketed : plain) // a title may be all brackets
    .replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/, ' ')
    // Shops append the version: "Song - Remastered 2011", "Song - Radio Edit"
    .replace(/\s+[-–—]\s+[^-–—]*\b(remaster(ed)?|radio edit|(single|album|radio|original|mono|stereo) (version|mix|edit)|bonus track|live)\b.*$/, ' ')
    .replace(/&|\bund\b/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/^the\s+/, '')
    .trim();
}

function levenshtein(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
}

// Equal after normalizing, allowing a typo or two in longer names
function sameName(a, b) {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // "Bravo Hits 86" is not a typo of "Bravo Hits 87"
  if (na.replace(/\D+/g, ' ').trim() !== nb.replace(/\D+/g, ' ').trim()) return false;
  return levenshtein(na, nb) / Math.max(na.length, nb.length) <= 0.1;
}

function artistMatches(rec, artist) {
  return creditsMatch(parseCredits(rec['artist-credit']), artist);
}

// When the song's length is known, the recording must have a matching one
function durationMatches(rec, durationSeconds) {
  if (!durationSeconds) return true;
  return !!rec.length && Math.abs(rec.length / 1000 - durationSeconds) <= MAX_DURATION_DIFF_S;
}

// Words that mark a different version of a song. The recording (title and
// disambiguation, e.g. "live, 1986-07-12: Wembley") and the song's own title
// must carry the same ones: no remix for the original, no studio take for a
// live file.
const VERSION_MARKERS = ['live', 'remix', 'mix', 'karaoke', 'instrumental', 'acoustic', 'demo', 'cover',
  'bootleg', 'dub', 'rework', 'excerpt', 'teaser', 'sped up', 'slowed', 'tribute', 'medley', 'reprise',
  'a cappella', 'unplugged', 'orchestral', 'broadcast', 'session', 'rehearsal', 'edit'];

function versionMarkers(str) {
  const text = ` ${String(str || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
  return VERSION_MARKERS.filter(m => text.includes(` ${m} `));
}

function isSameVersion(rec, title, album = null, duration = 0) {
  const own = new Set(versionMarkers(title));
  // Songs of a live album often don't say "live" in their own title
  if (versionMarkers(album).includes('live')) own.add('live');
  const theirs = new Set(versionMarkers(`${rec.title} ${rec.disambiguation || ''}`));
  // Recordings released only live or as bootleg are live performances
  const releases = rec.releases || [];
  if (releases.length && releases.every(rel =>
    (rel['release-group']?.['secondary-types'] || []).includes('Live') || rel.status === 'Bootleg')) theirs.add('live');
  const diff = [...own, ...theirs].filter(m => own.has(m) !== theirs.has(m));
  // "Radio Edit" / "Original Mix" often only stands in one of them; the exact
  // same length then tells that it is the same take
  const sameLength = duration && rec.length && Math.abs(rec.length / 1000 - duration) <= 3;
  return diff.every(m => sameLength && ['edit', 'mix'].includes(m));
}

function isStudioAlbum(rel) {
  const group = rel['release-group'] || {};
  return rel.status === 'Official' && group['primary-type'] === 'Album' && !(group['secondary-types'] || []).length;
}

function plainTitle(str) {
  return String(str || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// ── Artist credits ───────────────────────────────────────────────────────────
// MusicBrainz names every artist of a song or album on its own:
// [{ name: 'Adel Tawil', join: ' feat. ' }, { name: 'Matisyahu', join: '' }].
// The first one is the main artist.

const LATIN = /\p{Script=Latin}/u;

function parseCredits(artistCredit) {
  return (artistCredit || []).filter(c => c.name || c.artist?.name).map(c => {
    const credited = c.name || c.artist.name;
    const official = c.artist?.name || credited;
    return {
      // One name per artist ("Prince" also where credited as "The Artist"),
      // except when the official one is in another script than the credit
      name: LATIN.test(credited) && !LATIN.test(official) ? credited : official,
      credited, mbid: c.artist?.id || null, join: c.joinphrase || '',
    };
  });
}

/** The credit as one text: "Adel Tawil feat. Matisyahu" */
function creditText(credits) {
  return (credits || []).map((c, i) => (c.credited || c.name) + (i < credits.length - 1 ? (c.join || ', ') : '')).join('').trim();
}

/**
 * Does the credit name the artist of a file's tag? The tag may hold the full
 * credit, one of the artists, or the main artist among others in any
 * spelling ("Adel Tawil & Matisyahu").
 */
function creditsMatch(credits, artist) {
  if (!artist || !credits?.length) return false;
  if (sameName(creditText(credits), artist)) return true;
  if (credits.some(c => sameName(c.name, artist) || sameName(c.credited, artist))) return true;
  // Without cutting off "feat. ...": the guest may be the one that is named
  const words = ` ${normalizeName(String(artist).replace(/\b(feat|ft|featuring)\b\.?/gi, ','))} `;
  return [credits[0].name, credits[0].credited].some(n => {
    const main = normalizeName(n);
    return main.length >= 3 && words.includes(` ${main} `);
  });
}

// ── Recordings ───────────────────────────────────────────────────────────────

const RECORDING_INC = 'artist-credits+releases+release-groups+media+isrcs+genres+tags';
const LINKED_LIMIT = 25; // MusicBrainz lists at most 25 releases with a recording

function genreNames(...sources) {
  const names = [];
  for (const src of sources) {
    for (const list of [src?.genres, src?.tags]) {
      for (const g of [...(list || [])].sort((a, b) => (b.count || 0) - (a.count || 0))) if (!names.includes(g.name)) names.push(g.name);
    }
  }
  return names;
}

function toRelease(rel) {
  const group = rel['release-group'] || {};
  return {
    id: rel.id, title: rel.title, status: rel.status || null, date: rel.date || null,
    groupId: group.id || null, primary: group['primary-type'] || null, secondary: group['secondary-types'] || [],
    firstDate: group['first-release-date'] || null,
    credits: parseCredits(rel['artist-credit']),
    // Number of tracks on the medium that holds the song, and its place there
    tracks: (rel.media || []).flatMap(m => (m.tracks || []).map(t => ({ disc: m.position || 1, no: t.position || null, of: m['track-count'] || null }))),
  };
}

function toRecording(rec) {
  return {
    id: rec.id, title: rec.title, disambiguation: rec.disambiguation || '',
    duration: rec.length ? rec.length / 1000 : null,
    credits: parseCredits(rec['artist-credit']), isrcs: rec.isrcs || [],
    genres: genreNames(rec, ...(rec.releases || []).slice(0, 5).map(r => r['release-group']), rec['artist-credit']?.[0]?.artist).slice(0, 12),
    releases: (rec.releases || []).map(toRelease),
  };
}

/** A recording with everything cumu needs (credits, releases), or null. */
async function getRecording(id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return null;
  const rec = await fetchJson(`${BASE_URL}/ws/2/recording/${id}?inc=${RECORDING_INC}&fmt=json`);
  if (!rec?.id) return null;
  const out = toRecording(rec);
  if (out.releases.length >= LINKED_LIMIT) {
    const more = await fetchJson(`${BASE_URL}/ws/2/release?recording=${rec.id}&inc=artist-credits+release-groups&limit=100&fmt=json`);
    const have = new Set(out.releases.map(r => r.id));
    for (const rel of more?.releases || []) if (!have.has(rel.id)) out.releases.push(toRelease(rel));
  }
  return out;
}

/** Recordings with this ISRC (the number shops give each recording). */
async function getRecordingsByIsrc(isrc) {
  const code = String(isrc || '').replace(/[^a-z0-9]/gi, '').toUpperCase();
  if (!/^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(code)) return [];
  const body = await fetchJson(`${BASE_URL}/ws/2/isrc/${code}?inc=artist-credits&fmt=json`);
  return (body?.recordings || []).map(toRecording);
}

/**
 * Recordings whose title, artist, version and (when known) length agree with
 * the song, best first. `album` prefers recordings released on it.
 */
async function findRecordings({ title, artist, album = null, duration = 0 }) {
  const cleanTitle = cleanQueryTerm(String(title || '').replace(/\s*[\(\[][^\)\]]*[\)\]]/g, ' ')) || cleanQueryTerm(title);
  const cleanArtist = cleanQueryTerm(String(artist || '').replace(/\s+(feat\.?|ft\.?|featuring)\s.*$/i, ''));
  if (!cleanTitle || !cleanArtist) return [];

  const onAlbum = rec => (album && (rec.releases || []).some(r => sameName(r.title, album)) ? 0 : 1);
  const rank = rec => [
    onAlbum(rec),
    plainTitle(rec.title) === plainTitle(title) ? 0 : 1,
    (rec.releases || []).some(isStudioAlbum) ? 0 : 1,
    rec['first-release-date'] || '9999',
  ];
  const matches = data => (data?.recordings || [])
    .filter(rec => sameName(rec.title, title) && creditsMatch(parseCredits(rec['artist-credit']), artist)
      && durationMatches(rec, duration) && isSameVersion(rec, title, album, duration))
    .map(rec => ({ rec, rank: rank(rec) }))
    .sort((a, b) => a.rank[0] - b.rank[0] || a.rank[1] - b.rank[1] || a.rank[2] - b.rank[2] || a.rank[3].localeCompare(b.rank[3]))
    .map(m => toRecording(m.rec));

  const search = q => fetchJson(`${BASE_URL}/ws/2/recording?query=${encodeURIComponent(q)}&fmt=json&limit=50`);
  const found = matches(await search(`recording:"${cleanTitle}" AND artist:"${cleanArtist}"`));
  // Tags often differ slightly from MusicBrainz spelling: retry without quotes
  return found.length ? found : matches(await search(`recording:(${cleanTitle}) AND artist:(${cleanArtist})`));
}

// Studio albums first, then EPs/singles, then everything else; oldest first
function releaseGroupRank(rg) {
  const primary = rg['primary-type'];
  const secondary = (rg['secondary-types'] || []).length;
  return [primary === 'Album' && !secondary ? 0 : primary === 'Album' ? 1 : primary === 'EP' ? 2 : 3,
    rg['first-release-date'] || '9999'];
}

/**
 * Finds the MusicBrainz release group (an album across all its editions) for
 * an album title and artist. Used for album covers when no song lookup gave
 * us a release. Title and artist must both match; without an artist nothing
 * is returned, since the match could not be verified.
 * @returns {Promise<{id: string, title: string}|null>}
 */
async function searchReleaseGroup(albumTitle, artist) {
  const cleanTitle = cleanQueryTerm(albumTitle);
  const cleanArtist = cleanQueryTerm(artist);
  if (!cleanTitle || !cleanArtist) return null;

  const findMatch = (data) => (data?.['release-groups'] || [])
    .filter(rg => sameName(rg.title, albumTitle) && artistMatches(rg, artist))
    .sort((a, b) => {
      const ra = releaseGroupRank(a), rb = releaseGroupRank(b);
      return ra[0] - rb[0] || ra[1].localeCompare(rb[1]);
    })[0];

  const url = q => `${BASE_URL}/ws/2/release-group?query=${encodeURIComponent(q)}&fmt=json&limit=25`;
  let rg = findMatch(await fetchJson(url(`releasegroup:"${cleanTitle}" AND artist:"${cleanArtist}"`)));
  if (!rg) rg = findMatch(await fetchJson(url(`releasegroup:(${cleanTitle}) AND artist:(${cleanArtist})`)));
  return rg ? { id: rg.id, title: rg.title } : null;
}

/**
 * MusicBrainz id of an artist, found by name (for fanart.tv). Returns the id
 * or null when no artist matches well enough; throws when MusicBrainz is down.
 */
async function searchArtist(name) {
  const term = cleanQueryTerm(name);
  if (!term) return null;
  const url = `${BASE_URL}/ws/2/artist/?query=${encodeURIComponent(`artist:"${term}"`)}&fmt=json&limit=10`;
  const body = await fetchJson(url);
  const artists = (body?.artists || []).filter(a => Number(a.score) >= 85 && sameName(a.name, name));
  if (!artists.length) return null;
  // Several with the same name: the best known one (most releases / tags)
  artists.sort((a, b) => Number(b.score) - Number(a.score) || (b.tags?.length || 0) - (a.tags?.length || 0));
  return artists[0].id;
}

module.exports = {
  RETRY_DELAYS_MS,
  getRecording, getRecordingsByIsrc, findRecordings, searchReleaseGroup, searchArtist,
  sameName, normalizeName, versionMarkers, creditsMatch, creditText,
};
