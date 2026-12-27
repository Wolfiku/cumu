/**
 * src/websocket.js
 * WebSocket server for real-time cross-client state sync.
 *
 * Clients connect with: ws://<host>/ws?token=<access_token>
 * On successful auth, a room keyed by userId is created.
 * When any client pushes a state update via POST /api/sync, the server
 * broadcasts the new state to all other connected clients of that user.
 */

'use strict';

const { WebSocketServer, WebSocket } = require('ws');
const { getDB } = require('./db');
const { extractToken } = require('./middleware/auth');
const { adminCodeValid } = require('./adminCode');

/** Map<userId, Set<WebSocket>> */
const rooms = new Map();

function getUserIdFromToken(token) {
  if (!token) return null;
  const db = getDB();
  const now = Math.floor(Date.now() / 1000);
  const row = db.prepare(`
    SELECT t.user_id, t.admin_code_fp, u.role FROM oauth_tokens t
    JOIN users u ON u.id = t.user_id
    WHERE t.access_token = ? AND t.revoked = 0 AND t.access_expires_at > ? AND u.is_blocked = 0
  `).get(token, now);
  if (!row || !adminCodeValid(row.role, row.admin_code_fp)) return null;
  return row.user_id;
}

function broadcast(userId, payload, excludeSocket) {
  const room = rooms.get(userId);
  if (!room) return;
  const msg = JSON.stringify(payload);
  for (const ws of room) {
    if (ws !== excludeSocket && ws.readyState === WebSocket.OPEN) {
      ws.send(msg);
    }
  }
}

// ── One client (WebSocket, or HTTP: src/services/liveHttp.js) ───────────────

function joinRoom(userId, ws) {
  if (!rooms.has(userId)) rooms.set(userId, new Set());
  rooms.get(userId).add(ws);
  ws.send(JSON.stringify({ type: 'connected', userId }));
}

function handleMessage(userId, ws, raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  if (!msg || typeof msg !== 'object') return;

  // Accept ping messages
  if (msg.type === 'ping') {
    ws.send(JSON.stringify({ type: 'pong' }));
    return;
  }

  // Devices and listening parties (src/services/live.js)
  if (require('./services/live').onMessage(getDB(), userId, ws, msg)) return;

  // Accept state_update messages: broadcast to other clients
  if (msg.type === 'state_update' && msg.state) {
    broadcast(userId, { type: 'state_update', state: msg.state }, ws);
  }
}

function leaveRoom(userId, ws, code, reason) {
  const bye = code === 1000 && reason === 'bye';
  try { require('./services/live').onClose(getDB(), userId, ws, bye); } catch (e) { console.error('[ws] live close error:', e.message); }
  const room = rooms.get(userId);
  if (room) {
    room.delete(ws);
    if (room.size === 0) rooms.delete(userId);
  }
}

function createWsServer(httpServer) {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws' });
  // HTTP server errors (e.g. listen failures) are re-emitted here; server.js
  // handles them, so don't let them crash the process as unhandled events
  wss.on('error', () => {});

  // Reverse proxies close a WebSocket that is silent for a while (nginx: 60 s),
  // and a client that vanished never says so: ping everyone, drop the dead
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws._cumuAlive === false) { ws.terminate(); continue; }
      ws._cumuAlive = false;
      try { ws.ping(); } catch (_) {}
    }
  }, 25 * 1000);
  heartbeat.unref();
  wss.on('close', () => clearInterval(heartbeat));

  wss.on('connection', (ws, req) => {
    ws._cumuAlive = true;
    ws.on('pong', () => { ws._cumuAlive = true; });

    // Parse token from query string
    const url  = new URL(req.url, `http://${req.headers.host}`);
    const token = url.searchParams.get('token');
    const userId = getUserIdFromToken(token);

    if (!userId) {
      ws.send(JSON.stringify({ type: 'error', message: 'Unauthorized' }));
      ws.close(4001, 'Unauthorized');
      return;
    }

    joinRoom(userId, ws);

    ws.on('message', (raw) => {
      ws._cumuAlive = true;
      handleMessage(userId, ws, raw.toString());
    });

    ws.on('close', (code, reason) => leaveRoom(userId, ws, code, String(reason)));

    ws.on('error', (err) => {
      console.error('[ws] error for user', userId, err.message);
    });
  });

  return wss;
}

/**
 * Push a state update to all connected clients for a userId.
 * Called by sync route after a successful POST /api/sync.
 */
function pushStateUpdate(userId, state) {
  broadcast(userId, { type: 'state_update', state }, null);
}

/** Sends any event to every open connection of a user (e.g. share_received). */
function pushToUser(userId, payload) {
  broadcast(userId, payload, null);
}

module.exports = { createWsServer, joinRoom, leaveRoom, handleMessage, pushStateUpdate, pushToUser };
