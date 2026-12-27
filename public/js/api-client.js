/**
 * public/js/api-client.js
 * OAuth2 API Client for Cumu Web.
 *
 * Handles:
 *   - Token storage (localStorage)
 *   - Automatic token refresh via /oauth/token
 *   - Authenticated REST requests with Bearer header
 *   - WebSocket connection for real-time sync
 */

'use strict';

const CUMU_CLIENT_ID     = 'cumu-web';
const CUMU_CLIENT_SECRET = 'cumu-web-secret-internal';
const TOKEN_KEY          = 'cumu_access_token';
const REFRESH_KEY        = 'cumu_refresh_token';
const EXPIRES_KEY        = 'cumu_token_expires';

const CumuApi = (() => {
  let _ws = null;
  let _wsReconnectTimer = null;
  const _wsListeners = new Set();

  // ── Token Storage ──────────────────────────────────────────────────────────

  function getAccessToken()  { return localStorage.getItem(TOKEN_KEY); }
  function getRefreshToken() { return localStorage.getItem(REFRESH_KEY); }
  function getExpiry()       { return parseInt(localStorage.getItem(EXPIRES_KEY) || '0', 10); }

  function saveTokens({ access_token, refresh_token, expires_in }) {
    localStorage.setItem(TOKEN_KEY,   access_token);
    if (refresh_token) localStorage.setItem(REFRESH_KEY, refresh_token);
    localStorage.setItem(EXPIRES_KEY, String(Math.floor(Date.now() / 1000) + (expires_in || 3600)));
  }

  function clearTokens() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(REFRESH_KEY);
    localStorage.removeItem(EXPIRES_KEY);
  }

  function isTokenExpired() {
    const exp = getExpiry();
    if (!exp) return true;
    return Date.now() / 1000 >= exp - 30; // 30s buffer
  }

  // ── Network Helper ──────────────────────────────────────────────────────────

  const GET_TIMEOUT_MS = 30000;

  async function safeFetch(url, opts) {
    try {
      return await fetch(url, opts);
    } catch (err) {
      if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new Error('Der Server antwortet nicht. Bitte versuche es gleich noch einmal.');
      }
      if (err instanceof TypeError || (err.message && (err.message.includes('fetch') || err.message.includes('NetworkError') || err.message.includes('Failed to fetch')))) {
        throw new Error('Server nicht erreichbar. Bitte stelle sicher, dass der Backend-Server läuft.');
      }
      throw err;
    }
  }

  // ── OAuth2 Flow ────────────────────────────────────────────────────────────

  /**
   * Login: authorize (get code) + exchange for token.
   * Admins must also pass the admin login code from the server's .env.
   * Returns { ok: true, username, role, theme } or throws (err.code is set to
   * 'admin_code_required' / 'admin_code_invalid' when the admin code is missing or wrong).
   */
  // Admin code is remembered for 30 days per device: the server hands out a
  // trust token after the code was entered, stored per username.
  const ADMIN_TRUST_KEY = 'cumu_admin_trust';
  function getAdminTrust(username) {
    try { return (JSON.parse(localStorage.getItem(ADMIN_TRUST_KEY) || '{}'))[username] || undefined; } catch { return undefined; }
  }
  function setAdminTrust(username, token) {
    try {
      const all = JSON.parse(localStorage.getItem(ADMIN_TRUST_KEY) || '{}');
      all[username] = token;
      localStorage.setItem(ADMIN_TRUST_KEY, JSON.stringify(all));
    } catch {}
  }

  async function login(username, password, adminCode) {
    // Step 1: Get authorization code
    const authRes = await safeFetch('/oauth/authorize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: CUMU_CLIENT_ID,
        redirect_uri: window.location.origin,
        scope: 'read write admin',
        response_type: 'code',
        username,
        password,
        admin_code: adminCode || undefined,
        admin_trust: adminCode ? undefined : getAdminTrust(username),
      }),
    });

    let authData;
    try {
      authData = await authRes.json();
    } catch {
      throw new Error('Ungültige Antwort vom Server erhalten');
    }
    if (!authRes.ok) {
      const err = new Error(authData.error_description || authData.error || 'Autorisierung fehlgeschlagen');
      err.code = authData.error;
      throw err;
    }
    if (authData.admin_trust) setAdminTrust(username, authData.admin_trust);

    // Step 2: Exchange code for token
    const tokenRes = await safeFetch('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code: authData.code,
        redirect_uri: window.location.origin,
        client_id: CUMU_CLIENT_ID,
        client_secret: CUMU_CLIENT_SECRET,
      }),
    });

    let tokenData;
    try {
      tokenData = await tokenRes.json();
    } catch {
      throw new Error('Ungültige Token-Antwort vom Server');
    }
    if (!tokenRes.ok) throw new Error(tokenData.error_description || tokenData.error || 'Token-Austausch fehlgeschlagen');

    saveTokens(tokenData);

    // Fetch user info
    const me = await get('/user/me');
    return { ok: true, username: me.username, role: me.role, theme: me.theme };
  }

  // Requests and the WebSocket may need a fresh token at the same moment; the
  // refresh token works only once, so they share one refresh
  let _refreshing = null;
  function refreshTokens() {
    if (!_refreshing) _refreshing = doRefreshTokens().finally(() => { _refreshing = null; });
    return _refreshing;
  }

  async function doRefreshTokens() {
    const refresh = getRefreshToken();
    if (!refresh) throw new Error('No refresh token');

    const res = await safeFetch('/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: refresh,
        client_id: CUMU_CLIENT_ID,
        client_secret: CUMU_CLIENT_SECRET,
      }),
    });

    // Server restarting behind a proxy: the session is still good
    if (res.status >= 500) throw new Error(`Server-Fehler (HTTP ${res.status})`);

    let data;
    try {
      data = await res.json();
    } catch {
      clearTokens();
      throw new Error('Server error updating session');
    }
    if (!res.ok) {
      clearTokens();
      throw new Error('Session expired — please log in again');
    }
    saveTokens(data);
  }

  async function logout() {
    const token = getAccessToken();
    if (token) {
      try {
        await safeFetch('/oauth/revoke', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ token, client_id: CUMU_CLIENT_ID, client_secret: CUMU_CLIENT_SECRET }),
        });
      } catch {}
    }
    clearTokens();
    disconnectWs();
  }

  function isLoggedIn() {
    return !!getAccessToken();
  }

  // ── Authenticated Requests ─────────────────────────────────────────────────

  async function getAuthHeader() {
    if (isTokenExpired() && getRefreshToken()) {
      await refreshTokens();
    }
    const token = getAccessToken();
    return token ? { 'Authorization': `Bearer ${token}` } : {};
  }

  async function request(method, url, body, extraHeaders = {}) {
    const authHeader = await getAuthHeader();
    const headers = { 'Content-Type': 'application/json', ...authHeader, ...extraHeaders };

    const opts = { method, headers };
    if (body !== undefined) opts.body = JSON.stringify(body);
    // Reads give up after a while instead of leaving a page loading forever
    // (server restarting, proxy hanging). Writes may legitimately take longer.
    if (method === 'GET' && typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
      opts.signal = AbortSignal.timeout(GET_TIMEOUT_MS);
    }

    const res = await safeFetch(url, opts);

    if (res.status === 401) {
      // Try refresh once
      try {
        await refreshTokens();
        const retryAuth = await getAuthHeader();
        const res2 = await safeFetch(url, {
          method, headers: { 'Content-Type': 'application/json', ...retryAuth, ...extraHeaders },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
        return res2;
      } catch {
        clearTokens();
        window.dispatchEvent(new CustomEvent('cumu:unauthorized'));
        throw new Error('Session expired');
      }
    }

    return res;
  }

  // Error pages of a reverse proxy (502/504 HTML) are no JSON: report them
  // as an error instead of a JSON parse failure
  async function readJson(res) {
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(res.ok ? 'Ungültige Antwort vom Server' : `Server-Fehler (HTTP ${res.status})`);
    }
  }

  async function get(url)              { return readJson(await request('GET', url)); }
  async function post(url, body)       { return (await request('POST', url, body)).json(); }
  async function put(url, body)        { return (await request('PUT', url, body)).json(); }
  async function del(url)              { return (await request('DELETE', url)).json(); }

  async function postForm(url, formData) {
    const authHeader = await getAuthHeader();
    const res = await fetch(url, { method: 'POST', headers: authHeader, body: formData });
    return res.json();
  }

  /** Build a streaming URL with token appended for <audio> src */
  function streamUrl(songId) {
    const token = getAccessToken();
    return `/stream/${encodeURIComponent(songId)}${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  }

  /** Build a download URL */
  function downloadUrl(songId) {
    const token = getAccessToken();
    return `/stream/${encodeURIComponent(songId)}/download${token ? `?token=${encodeURIComponent(token)}` : ''}`;
  }

  // ── WebSocket ──────────────────────────────────────────────────────────────

  function scheduleWsReconnect(ms) {
    clearTimeout(_wsReconnectTimer);
    _wsReconnectTimer = setTimeout(connectWs, ms);
  }

  async function connectWs() {
    if (_ws && _ws.readyState <= 1) return;
    clearTimeout(_wsReconnectTimer);
    // An expired token would be refused again and again
    if (isTokenExpired() && getRefreshToken()) {
      try { await refreshTokens(); } catch { if (isLoggedIn()) scheduleWsReconnect(5000); return; }
      if (_ws && _ws.readyState <= 1) return; // connected meanwhile
    }
    const token = getAccessToken();
    if (!token) return;

    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${location.host}/ws?token=${encodeURIComponent(token)}`);
    let answered = false; // the server's first message ("connected") came through
    const giveUp = setTimeout(() => { if (!answered) ws.close(); }, 8000);
    _ws = ws;
    ws.addEventListener('message', (e) => {
      answered = true;
      clearTimeout(giveUp);
      wsReceive(e.data);
    });
    ws.addEventListener('close', (e) => {
      clearTimeout(giveUp);
      // Never got through (reverse proxy without WebSocket support): plain HTTP
      if (!answered && _ws === ws) { _ws = httpSocket(); return; }
      wsClosed(ws, e.code);
    });
    ws.addEventListener('error', () => {});
  }

  function wsReceive(data) {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    _wsListeners.forEach(fn => fn(msg));
  }

  function wsClosed(ws, code) {
    if (_ws !== ws) return; // an old connection, there is a newer one
    _ws = null;
    _wsListeners.forEach(fn => fn({ type: 'ws_closed', code }));
    if (isLoggedIn()) scheduleWsReconnect(2000);
  }

  /**
   * The live connection over HTTP (src/services/liveHttp.js), with the parts
   * of a WebSocket that are used here: readyState, send, close.
   */
  function httpSocket() {
    let sid = null;
    let outbox = [];
    let sending = false;
    const s = {
      readyState: 0,
      send(data) { outbox.push(data); flush(); },
      close() {
        if (s.readyState === 3) return;
        s.readyState = 3;
        if (sid) post('/api/live/close', { sid }).catch(() => {});
      },
    };
    const end = (code) => {
      if (s.readyState === 3) return;
      s.readyState = 3;
      wsClosed(s, code);
    };
    const wait = (ms) => new Promise(r => setTimeout(r, ms));

    // One request at a time, so the messages stay in order
    async function flush() {
      if (sending) return;
      sending = true;
      while (outbox.length && s.readyState === 1) {
        const messages = outbox;
        outbox = [];
        try {
          const r = await post('/api/live/send', { sid, messages });
          if (r.closed) end(r.closed);
        } catch (_) { end(1006); }
      }
      sending = false;
    }

    (async () => {
      try {
        sid = (await post('/api/live/open', {})).sid;
      } catch (_) {}
      if (s.readyState === 3) { if (sid) post('/api/live/close', { sid }).catch(() => {}); return; }
      if (!sid) { end(1006); return; }
      s.readyState = 1;
      let after = 0;
      let failures = 0;
      while (s.readyState === 1) {
        try {
          const r = await post('/api/live/poll', { sid, after });
          if (s.readyState !== 1) return;
          if (r.closed) { end(r.closed); return; }
          if (!Array.isArray(r.messages)) throw new Error('no live answer');
          failures = 0;
          after = r.seq;
          r.messages.forEach(wsReceive);
        } catch (_) {
          if (++failures >= 3) { end(1006); return; }
          await wait(1500);
        }
      }
    })();
    return s;
  }

  function disconnectWs() {
    clearTimeout(_wsReconnectTimer);
    const ws = _ws;
    _ws = null;
    if (ws) ws.close(1000, 'bye');
  }

  function onWsMessage(fn) {
    _wsListeners.add(fn);
    return () => _wsListeners.delete(fn);
  }

  /** Returns false when there is no connection (nothing was sent). */
  function wsPush(type, payload) {
    if (!_ws || _ws.readyState !== 1) return false;
    _ws.send(JSON.stringify({ type, ...payload }));
    return true;
  }

  // Public API
  return {
    login, logout, refreshTokens, isLoggedIn, clearTokens,
    get, post, put, del, postForm,
    streamUrl, downloadUrl,
    connectWs, disconnectWs, onWsMessage, wsPush,
    getAccessToken,
  };
})();

window.CumuApi = CumuApi;
