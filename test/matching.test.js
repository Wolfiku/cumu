// Recognition of songs from upload and scan to artists and albums, against
// stand-ins for MusicBrainz and AcoustID. Needs ffmpeg for the test files.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const mock = require('./mock-services');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cumu-test-'));
const music = path.join(dir, 'music');
fs.mkdirSync(music);

/** An audio file of some seconds with tags. The length identifies the sound. */
function audio(file, seconds, tags = {}, args = []) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const meta = Object.entries(tags).flatMap(([k, v]) => ['-metadata', `${k}=${v}`]);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `anoisesrc=d=${seconds}:seed=${seconds}`, ...args, ...meta, file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return file;
}

const hasTools = spawnSync('ffmpeg', ['-version']).status === 0;
test('song recognition', { skip: !hasTools && 'ffmpeg missing' }, async t => {
  const services = await mock.start({
    3: [[200, 0.98, 50]], 4: [[201, 0.99, 80]], 5: [[202, 0.97, 10]],
    6: [[203, 0.99, 100]], 8: [[205, 0.99, 100]],
    7: [[204, 0.95, 5], [205, 0.94, 5]],
  });
  process.env.DB_PATH = path.join(dir, 'cumu.db');
  process.env.MUSIC_PATH = music;
  process.env.MUSICBRAINZ_URL = services.url;
  process.env.ACOUSTID_URL = `${services.url}/v2/lookup`;
  process.chdir(dir);

  const auth = require('../src/middleware/auth');
  const asAdmin = (req, res, next) => { req.user = { id: 'u1', username: 'a', role: 'admin' }; next(); };
  for (const k of ['requireAuth', 'requireAdmin']) auth[k] = asAdmin;
  const dbm = require('../src/db');
  dbm.initDB();
  const db = dbm.getDB();
  db.prepare("INSERT INTO users (id, username, password, role) VALUES ('u1','a','x','admin')").run();
  for (const [k, v] of Object.entries({ musicPath: music, musicPathChosen: true, acoustidApiKey: 'good-key', coverAutoEnabled: false, initialScanDone: true, albumMergeBackup: 2 })) dbm.setConfig(k, v);

  const express = require('express');
  const admin = require('../src/routes/admin');
  const app = express();
  app.use(express.json());
  app.use(['/api', '/admin'], require('../src/services/songArtists').withArtists(dbm.getDB));
  app.use('/api', require('../src/routes/api'));
  app.use('/admin', admin);
  const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    return res.json();
  };
  const upload = async (...files) => {
    const fd = new FormData();
    for (const f of files) fd.append('files', new Blob([fs.readFileSync(f)]), path.basename(f));
    return (await fetch(`${base}/admin/upload`, { method: 'POST', body: fd })).json();
  };
  const reset = () => {
    for (const x of ['song_matches', 'song_artists', 'library', 'playlist_songs', 'songs', 'albums', 'artists']) db.prepare(`DELETE FROM ${x}`).run();
    fs.rmSync(music, { recursive: true, force: true });
    fs.mkdirSync(music);
  };
  const songs = async () => (await call('GET', '/api/songs')).sort((a, b) => a.title.localeCompare(b.title));
  const artistNames = () => db.prepare('SELECT name FROM artists ORDER BY name').all().map(a => a.name);
  const inDir = name => path.join(dir, 'in', name);

  await t.test('upload without tags and with a hash as name is recognized by sound', async () => {
    reset();
    await upload(audio(inDir('9f86d081884c7d659a2feaa0c55ad015.mp3'), 6));
    const [s] = await songs();
    assert.equal(s.title, 'Du hast');
    assert.equal(s.artist_name, 'Rammstein');
    assert.equal(s.album_title, 'Sehnsucht'); // not the best-of
    assert.equal(s.track_number, 5);
  });

  await t.test('guests are artists of their own and the album stays whole', async () => {
    reset();
    const tag = (title, artist) => ({ title, artist, album: 'Lieder' }); // no album artist tag
    await upload(
      audio(inDir('1.mp3'), 3, tag('Lieder', 'Adel Tawil')),
      audio(inDir('2.mp3'), 4, tag('Zuhause (feat. Matisyahu)', 'Adel Tawil & Matisyahu')),
      audio(inDir('3.mp3'), 5, tag('Weinen', 'Adel Tawil')),
    );
    const list = await songs();
    assert.deepEqual(list.map(s => s.title), ['Lieder', 'Weinen', 'Zuhause']);
    assert.deepEqual(artistNames(), ['Adel Tawil', 'Matisyahu']);
    assert.equal(new Set(list.map(s => s.album_id)).size, 1);
    const zuhause = list[2];
    assert.deepEqual(zuhause.artists.map(a => [a.name, a.role]), [['Adel Tawil', 'main'], ['Matisyahu', 'secondary']]);
    assert.equal(zuhause.artist_name, 'Adel Tawil feat. Matisyahu');
    assert.equal(zuhause.artist_id, list[0].artist_id);
    assert.deepEqual((await call('GET', '/api/artists')).map(a => a.name), ['Adel Tawil']);
    const guest = await call('GET', `/api/artists/${zuhause.artists[1].id}`);
    assert.deepEqual(guest.songs.map(s => s.title), ['Zuhause']);
    assert.deepEqual(guest.appears_on.map(a => a.title), ['Lieder']);
    assert.equal(guest.albums.length, 0);
  });

  await t.test('names with & and / stay one artist', async () => {
    reset();
    audio(path.join(music, 'SG', 'a.mp3'), 7, { title: 'Mrs. Robinson', artist: 'Simon & Garfunkel', album: 'Bookends' });
    audio(path.join(music, 'AC', 'b.mp3'), 8, { title: 'Hells Bells', artist: 'AC/DC', album: 'Back in Black' }, ['-id3v2_version', '3']);
    await admin.runLibraryScan();
    assert.deepEqual(artistNames(), ['AC/DC', 'Simon & Garfunkel']);
    assert.deepEqual((await songs()).map(s => s.lookup_status), ['matched', 'matched']);
  });

  await t.test('tags that contradict the sound are not overwritten but shown for review', async () => {
    reset();
    audio(path.join(music, 'x.mp3'), 6, { title: 'Something else', artist: 'Somebody' });
    await admin.runLibraryScan();
    const [s] = await songs();
    assert.equal(s.title, 'Something else');
    assert.equal(s.lookup_status, 'review');
    const review = await call('GET', '/admin/matching/review');
    assert.equal(review.total, 1);
    assert.equal(review.songs[0].suggestions[0].title, 'Du hast');
    await call('POST', `/admin/matching/review/${s.id}`, { recordingId: review.songs[0].suggestions[0].recordingId });
    const [after] = await songs();
    assert.equal(after.title, 'Du hast');
    assert.equal(after.album_title, 'Sehnsucht');
    assert.equal(after.is_user_edited, 1);
    assert.equal((await call('GET', '/admin/matching/review')).total, 0);
  });

  await t.test('an ambiguous sound without tags is never guessed', async () => {
    reset();
    audio(path.join(music, 'track 01.mp3'), 7);
    await admin.runLibraryScan();
    assert.equal((await songs())[0].lookup_status, 'review');
  });

  await t.test('without AcoustID key text search still separates artists', async () => {
    reset();
    dbm.setConfig('acoustidApiKey', '');
    await upload(audio(inDir('z.mp3'), 4, { title: 'Zuhause', artist: 'Adel Tawil feat. Matisyahu', album: 'Bravo Hits 86', album_artist: 'Various Artists' }));
    const [s] = await songs();
    assert.deepEqual(s.artists.map(a => a.name), ['Adel Tawil', 'Matisyahu']);
    assert.equal(s.album_title, 'Bravo Hits 86');
    assert.equal(db.prepare('SELECT ar.name FROM albums al JOIN artists ar ON ar.id = al.artist_id').get().name, 'Various Artists');
    dbm.setConfig('acoustidApiKey', 'good-key');
  });

  await t.test('song unknown everywhere: the album artist tag still separates the guest', async () => {
    reset();
    await upload(audio(inDir('u.mp3'), 9, { title: 'Neu', artist: 'Adel Tawil & Mohammed', album: 'Privat', album_artist: 'Adel Tawil' }));
    const [s] = await songs();
    assert.equal(s.lookup_status, 'unmatched');
    assert.deepEqual(s.artists.map(a => a.name), ['Adel Tawil', 'Mohammed']);
    assert.deepEqual(artistNames(), ['Adel Tawil', 'Mohammed']);
  });

  await t.test('song unknown everywhere: the rest of the album separates the guest too', async () => {
    reset();
    const tag = (title, artist) => ({ title, artist, album: 'Lieder' });
    await upload(
      audio(inDir('k1.mp3'), 3, tag('Lieder', 'Adel Tawil')),
      audio(inDir('k3.mp3'), 5, tag('Weinen', 'Adel Tawil')),
      audio(inDir('k9.mp3'), 9, tag('Neu', 'Adel Tawil & Mohammed')),
    );
    const neu = (await songs()).find(s => s.title === 'Neu');
    assert.deepEqual(neu.artists.map(a => a.name), ['Adel Tawil', 'Mohammed']);
    assert.deepEqual(artistNames(), ['Adel Tawil', 'Mohammed']);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM albums').get().c, 1);
  });

  await t.test('rematch: preview changes nothing, apply repairs an old library and keeps ids, playlists and edits', async () => {
    reset();
    const f = (name, sec, tags) => { audio(path.join(music, name), sec, tags); return name; };
    const album = 'Lieder';
    const rows = [
      ['s1', 'Lieder', 'a1', 'al1', f('L/1.mp3', 3, { title: 'Lieder', artist: 'Adel Tawil', album }), 0],
      ['s2', 'Zuhause', 'a2', 'al2', f('L/2.mp3', 4, { title: 'Zuhause', artist: 'Adel Tawil & Matisyahu', album }), 0],
      ['s3', '59e4d437-5ddd-4a4b-a6d0-ab06fb741689', null, null, f('59e4d437-5ddd-4a4b-a6d0-ab06fb741689.mp3', 6, {}), 0],
      ['s4', 'Mein Titel', 'a1', null, f('own.mp3', 8, { title: 'Hells Bells', artist: 'AC/DC' }), 1],
    ];
    db.exec(`INSERT INTO artists (id, name) VALUES ('a1','Adel Tawil'), ('a2','Adel Tawil & Matisyahu');
      INSERT INTO albums (id, title, artist_id) VALUES ('al1','Lieder','a1'), ('al2','Lieder','a2');
      INSERT INTO library (user_id, album_id) VALUES ('u1','al2'); INSERT INTO library (user_id, artist_id) VALUES ('u1','a2');
      INSERT OR IGNORE INTO playlists (id, name, user_id) VALUES ('p1','P','u1');`);
    for (const r of rows) {
      db.prepare('INSERT INTO songs (id, title, artist_id, album_id, filename, is_user_edited, created_at) VALUES (?,?,?,?,?,?,1)').run(...r);
      db.prepare("INSERT INTO playlist_songs (playlist_id, song_id) VALUES ('p1', ?)").run(r[0]);
    }
    const snapshot = () => JSON.stringify([db.prepare('SELECT id, title, artist_id, album_id FROM songs ORDER BY id').all(), artistNames()]);
    const before = snapshot();
    await call('POST', '/admin/rematch/start');
    let status;
    do { await new Promise(r => setTimeout(r, 200)); status = (await call('GET', '/admin/matching/status')).rematch; } while (status.state === 'running');
    assert.equal(status.state, 'ready');
    const preview = await call('GET', '/admin/rematch/preview');
    assert.equal(snapshot(), before);
    assert.deepEqual(preview.counts, { total: 3, matched: 3, review: 0, unmatched: 0, changed: 2 });
    assert.equal(preview.changes.find(c => c.id === 's3').after.artist, 'Rammstein');

    const applied = await call('POST', '/admin/rematch/apply', {});
    assert.equal(applied.ok, true);
    assert.ok(fs.existsSync(applied.backup));
    const now = Object.fromEntries((await songs()).map(s => [s.id, s]));
    assert.equal(now.s2.album_id, now.s1.album_id);
    assert.equal(now.s2.artist_id, 'a1');
    assert.equal(now.s3.title, 'Du hast');
    assert.equal(now.s4.title, 'Mein Titel');
    assert.ok(!artistNames().includes('Adel Tawil & Matisyahu'));
    assert.equal(db.prepare('SELECT COUNT(*) c FROM playlist_songs').get().c, 4);
    assert.deepEqual(db.prepare('SELECT album_id, artist_id FROM library ORDER BY album_id').all(), [{ album_id: null, artist_id: 'a1' }, { album_id: now.s1.album_id, artist_id: null }]);
  });

  await t.test('editing keeps the artists apart', async () => {
    const id = 's2';
    await call('PUT', `/api/songs/${id}`, { title: 'Zuhause!', artist: 'Adel Tawil; Matisyahu' });
    let s = await call('GET', `/api/songs/${id}`);
    assert.equal(s.artist_name, 'Adel Tawil feat. Matisyahu'); // unchanged
    await call('PUT', `/api/songs/${id}`, { artist: 'Adel Tawil; Sido; Matisyahu' });
    s = await call('GET', `/api/songs/${id}`);
    assert.deepEqual(s.artists.map(a => a.name), ['Adel Tawil', 'Sido', 'Matisyahu']);
    assert.equal(s.is_user_edited, 1);
  });

  await t.test('MusicBrainz down: nothing is lost or changed, the next scan catches up', async () => {
    reset();
    require('../src/services/musicbrainz').RETRY_DELAYS_MS.length = 0;
    for (let i = 1; i <= 5; i++) audio(path.join(music, `${i}.mp3`), 10 + i, { title: 'Hells Bells', artist: 'AC/DC' });
    audio(path.join(music, 'z.mp3'), 8, { title: 'Hells Bells', artist: 'AC/DC' });
    services.calls.down = true;
    const down = await admin.runLibraryScan();
    assert.equal(down.error, 3); // gives up instead of trying all of them
    assert.ok((await songs()).every(s => s.title === 'Hells Bells' && ['error', 'pending'].includes(s.lookup_status)));
    services.calls.down = false;
    await admin.runLibraryScan();
    assert.ok((await songs()).every(s => !['error', 'pending', 'recognized'].includes(s.lookup_status)));
    assert.equal((await songs()).find(s => s.filename === 'z.mp3').lookup_status, 'matched');
  });

  await t.test('a refused key falls back to text instead of failing', async () => {
    reset();
    await call('PUT', '/admin/config', { acoustidApiKey: 'bad' });
    assert.equal((await call('POST', '/admin/acoustid/test', {})).ok, false);
    await upload(audio(inDir('h.mp3'), 8, { title: 'Hells Bells', artist: 'AC/DC' }));
    assert.equal((await songs())[0].lookup_status, 'matched');
  });

  server.close();
  services.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
  setImmediate(() => process.exit());
});
