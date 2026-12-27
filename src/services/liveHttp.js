/**
 * src/services/liveHttp.js
 * The live connection over plain HTTP, for networks where the WebSocket
 * (/ws) does not get through (reverse proxy without WebSocket support).
 * Without it devices and listening parties would silently do nothing.
 *
 *   POST /api/live/open                       -> { sid }
 *   POST /api/live/poll  { sid, after }       -> { messages: [json], seq } or { closed: code }
 *                                                (waits until there is something)
 *   POST /api/live/send  { sid, messages: [] }
 *   POST /api/live/close { sid }              signed out
 *
 * `after` is the seq of the last answer that arrived: messages are kept until
 * then, so a lost answer loses nothing. A session acts like a WebSocket for
 * the rest of the server (readyState, send, close).
 */

'use strict';

const { v4: uuidv4 } = require('uuid');
const { requireAuth } = require('../middleware/auth');

const POLL_MS = 20 * 1000;   // below the usual 60 s proxy timeout
const EXPIRE_MS = 45 * 1000; // no poll for this long: the client is gone
const GONE_MS = 8 * 1000;    // the waiting poll broke off (tab closed) and no new one came
const MAX_QUEUE = 500;
const MAX_PER_USER = 20;

/** sid -> HttpSocket */
const sessions = new Map();

class HttpSocket {
  constructor(userId) {
    this.id = uuidv4();
    this.userId = userId;
    this.readyState = 1;
    this.queue = []; // { seq, data }
    this.seq = 0;
    this.waiting = null;
    this.onclose = null;
    this.touch();
  }

  touch(ms = EXPIRE_MS) {
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => this.close(1001, 'timeout'), ms);
    this.expiry.unref();
  }

  send(data) {
    if (this.readyState !== 1) return;
    this.queue.push({ seq: ++this.seq, data: String(data) });
    if (this.queue.length > MAX_QUEUE) this.queue.shift();
    // A moment later, so messages sent together arrive together
    if (this.waiting) setImmediate(() => this.flush());
  }

  flush() {
    const answer = this.waiting;
    if (!answer) return;
    this.waiting = null;
    answer(this.queue.length
      ? { messages: this.queue.map(m => m.data), seq: this.seq }
      : { messages: [], seq: this.seq });
  }

  poll(after, res) {
    this.touch();
    this.queue = this.queue.filter(m => m.seq > after);
    this.flush(); // an older poll of this client
    let timer = null;
    const answer = (body) => { clearTimeout(timer); if (!res.writableEnded && !res.destroyed) res.json(body); };
    this.waiting = answer;
    if (this.queue.length) { this.flush(); return; }
    timer = setTimeout(() => { if (this.waiting === answer) this.flush(); }, POLL_MS);
    res.on('close', () => { clearTimeout(timer); if (this.waiting === answer) { this.waiting = null; if (this.readyState === 1) this.touch(GONE_MS); } });
  }

  close(code = 1000, reason = '') {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    clearTimeout(this.expiry);
    sessions.delete(this.id);
    if (this.waiting) { this.waiting({ closed: code }); this.waiting = null; }
    if (this.onclose) this.onclose(code, reason);
  }
}

function register(router) {
  const { joinRoom, leaveRoom, handleMessage } = require('../websocket');

  router.use('/live', requireAuth, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.path === '/open') return next();
    const s = sessions.get(String((req.body && req.body.sid) || ''));
    if (!s || s.userId !== req.user.id) return res.json({ closed: 1001 });
    req.live = s;
    next();
  });

  router.post('/live/open', (req, res) => {
    const mine = [...sessions.values()].filter(s => s.userId === req.user.id);
    if (mine.length >= MAX_PER_USER) mine[0].close(1001, 'too many');
    const s = new HttpSocket(req.user.id);
    sessions.set(s.id, s);
    s.onclose = (code, reason) => leaveRoom(s.userId, s, code, reason);
    joinRoom(s.userId, s);
    res.json({ sid: s.id });
  });

  router.post('/live/poll', (req, res) => req.live.poll(Number(req.body.after) || 0, res));

  router.post('/live/send', (req, res) => {
    for (const m of Array.isArray(req.body.messages) ? req.body.messages.slice(0, 100) : []) {
      handleMessage(req.live.userId, req.live, m);
    }
    res.json({ ok: true });
  });

  router.post('/live/close', (req, res) => { req.live.close(1000, 'bye'); res.json({ ok: true }); });
}

module.exports = { register };
