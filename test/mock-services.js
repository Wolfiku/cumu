// Small stand-ins for MusicBrainz and AcoustID, answering in their formats.
'use strict';
const http = require('http');

const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const artists = { adel: [1, 'Adel Tawil'], mati: [2, 'Matisyahu'], sg: [3, 'Simon & Garfunkel'], ramm: [4, 'Rammstein'], acdc: [5, 'AC/DC'], sido: [6, 'Sido'] };
const VA = { name: 'Various Artists', joinphrase: '', artist: { id: '89ad4ac3-39f7-470e-963a-56509c546377', name: 'Various Artists' } };
const credit = (...parts) => parts.map((p, i) => ({ name: artists[p][1], joinphrase: i < parts.length - 1 ? ' feat. ' : '', artist: { id: uuid(artists[p][0]), name: artists[p][1] } }));

const releases = {
  lieder: { n: 100, title: 'Lieder', ac: credit('adel'), date: '2013-11-08', of: 3 },
  hits: { n: 101, title: 'Bravo Hits 86', ac: [VA], date: '2014-07-01', of: 40, secondary: ['Compilation'] },
  sehnsucht: { n: 102, title: 'Sehnsucht', ac: credit('ramm'), date: '1997-08-22', of: 11 },
  best: { n: 103, title: 'Best of Rammstein', ac: credit('ramm'), date: '2011-01-01', of: 16, secondary: ['Compilation'] },
  bookends: { n: 104, title: 'Bookends', ac: credit('sg'), date: '1968-04-03', of: 12 },
  black: { n: 105, title: 'Back in Black', ac: credit('acdc'), date: '1980-07-25', of: 10 },
};
const recordings = [
  { n: 200, title: 'Lieder', ac: credit('adel'), len: 3, on: { lieder: 1 }, isrc: 'DEUM71300001' },
  { n: 201, title: 'Zuhause', ac: credit('adel', 'mati'), len: 4, on: { lieder: 2, hits: 7 } },
  { n: 202, title: 'Weinen', ac: credit('adel'), len: 5, on: { lieder: 3 } },
  { n: 203, title: 'Du hast', ac: credit('ramm'), len: 6, on: { sehnsucht: 5, best: 2 } },
  { n: 204, title: 'Mrs. Robinson', ac: credit('sg'), len: 7, on: { bookends: 10 } },
  { n: 205, title: 'Hells Bells', ac: credit('acdc'), len: 8, on: { black: 1 } },
  { n: 206, title: 'Astronaut', ac: credit('sido'), len: 6, on: { hits: 9 } },
];

const relJson = (key, no) => {
  const r = releases[key];
  return {
    id: uuid(r.n), title: r.title, status: 'Official', date: r.date, 'artist-credit': r.ac,
    'release-group': { id: uuid(r.n + 1000), 'primary-type': 'Album', 'secondary-types': r.secondary || [], 'first-release-date': r.date, genres: [{ name: 'pop', count: 3 }] },
    media: [{ position: 1, 'track-count': r.of, tracks: [{ position: no }] }],
  };
};
const recJson = r => ({
  id: uuid(r.n), title: r.title, length: r.len * 1000, 'artist-credit': r.ac, isrcs: r.isrc ? [r.isrc] : [], score: 100,
  releases: Object.entries(r.on).map(([k, no]) => relJson(k, no)),
});

/** sound: seconds of the test file -> [recording number, score, sources][] */
function start(sound = {}) {
  const calls = { mb: 0, acoustid: 0 };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (body, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/v2/lookup') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        calls.acoustid++;
        const p = new URLSearchParams(body);
        if (p.get('client') !== 'good-key') return send({ status: 'error', error: { code: 4, message: 'invalid API key' } }, 400);
        const hits = sound[p.get('duration')] || [];
        send({ status: 'ok', results: hits.map(([n, score, sources]) => {
          const r = recordings.find(x => x.n === n);
          return { id: `fp${n}`, score, recordings: [{ id: uuid(n), title: r.title, duration: r.len, sources, artists: r.ac.map(a => ({ id: a.artist.id, name: a.name, joinphrase: a.joinphrase })) }] };
        }) });
      });
      return;
    }
    calls.mb++;
    if (calls.down) return send({ error: 'busy' }, 503);
    let m;
    if ((m = url.pathname.match(/^\/ws\/2\/recording\/(.+)$/))) {
      const r = recordings.find(x => uuid(x.n) === m[1]);
      return r ? send(recJson(r)) : send({ error: 'Not Found' }, 404);
    }
    if ((m = url.pathname.match(/^\/ws\/2\/isrc\/(.+)$/))) return send({ recordings: recordings.filter(x => x.isrc === m[1]).map(recJson) });
    if (url.pathname === '/ws/2/recording') {
      const q = url.searchParams.get('query').toLowerCase();
      return send({ recordings: recordings.filter(r => q.includes(r.title.toLowerCase().replace('.', '')) || q.includes(r.title.toLowerCase())).map(recJson) });
    }
    send({}, 404);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, calls, uuid, close: () => server.close() })));
}
module.exports = { start, uuid };
