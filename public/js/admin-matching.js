/**
 * cumu Admin — tab "Zuordnung": recognition by sound (AcoustID key), the songs
 * cumu is not sure about, and recognizing the whole library again.
 */
const CumuMatching = (function () {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = n => Number(n || 0).toLocaleString('de-DE');
  const time = s => (s ? `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}` : '');
  const PRIMARY = 'px-md py-sm bg-text-high-contrast text-on-primary font-body-sm text-body-sm rounded-lg hover:scale-105 active:scale-95 transition-all font-bold';
  const SECONDARY = 'px-md py-sm border border-border-subtle text-on-surface font-body-sm text-body-sm rounded-lg hover:bg-surface-bright transition-all';
  const CARD = 'flex flex-col gap-md border border-border-subtle rounded-xl p-lg bg-surface-bright/40 mb-xl';
  const HEAD = 'font-title-sm text-title-sm text-on-surface font-bold';
  const TEXT = 'font-body-sm text-body-sm text-text-muted';
  const SHOWN = 300;

  let timer = null;
  let lastState = null;
  const el = id => document.getElementById(id);

  function message(id, text, kind) {
    const box = el(id);
    if (!box) return;
    box.textContent = text;
    box.className = `font-body-sm text-body-sm ${kind === 'error' ? 'text-red-500' : kind === 'ok' ? 'text-green-600' : 'text-text-muted'}`;
  }

  /** Runs an action and shows its error next to it instead of failing silently. */
  async function attempt(id, action) {
    try { await action(); } catch (err) { message(id, `Fehler: ${err.message}`, 'error'); }
  }

  async function render(container) {
    clearTimeout(timer);
    lastState = null;
    const cfg = await CumuApi.get('/admin/config');
    container.innerHTML = `
      <section class="${CARD}">
        <h3 class="${HEAD}">Lieder am Klang erkennen (AcoustID)</h3>
        <p class="${TEXT}">cumu berechnet auf dem Server einen Fingerabdruck des Liedes und fragt AcoustID, welches Lied das ist. Das Lied selbst verlässt den Server nicht. Der kostenlose Key ist ein Anwendungs-Key von <a class="underline" href="https://acoustid.org/new-application" target="_blank" rel="noopener">acoustid.org/new-application</a> (nicht der persönliche Key deines Kontos).</p>
        <div class="flex items-center gap-sm flex-wrap">
          <input type="password" id="acoustidKey" aria-label="AcoustID-Key" value="${esc(cfg.acoustidApiKey)}" placeholder="AcoustID Anwendungs-Key" autocomplete="off" class="font-body-sm text-body-sm text-on-surface bg-background border border-border-subtle rounded-lg px-md py-sm w-72 focus:outline-none focus:border-text-muted" />
          <button type="button" id="acoustidSave" class="${PRIMARY}">Speichern und testen</button>
        </div>
        <div id="acoustidMsg" class="${TEXT}"></div>
      </section>

      <section class="${CARD}">
        <h3 class="${HEAD}">Ganze Bibliothek neu zuordnen</h3>
        <p class="${TEXT}">Erkennt alle Lieder neu und zeigt dir zuerst, was sich ändern würde. Erst wenn du es übernimmst, wird etwas geschrieben, vorher mit Backup. Playlists und Favoriten bleiben, von Hand bearbeitete Lieder werden nicht angefasst.</p>
        <div id="rematchBox"></div>
        <div id="rematchMsg" class="${TEXT}"></div>
      </section>

      <section class="${CARD}">
        <h3 class="${HEAD}">Bitte prüfen <span id="reviewCount" class="text-text-muted font-normal"></span></h3>
        <p class="${TEXT}">Bei diesen Liedern ist cumu nicht sicher und hat deshalb nichts geändert.</p>
        <div id="reviewList" class="flex flex-col gap-md"></div>
      </section>`;

    el('acoustidSave').addEventListener('click', () => attempt('acoustidMsg', async () => {
      message('acoustidMsg', 'Teste den Key…');
      await CumuApi.put('/admin/config', { acoustidApiKey: el('acoustidKey').value.trim() });
      const res = await CumuApi.post('/admin/acoustid/test', {});
      message('acoustidMsg', res.message, res.ok ? 'ok' : 'error');
    }));
    const list = el('reviewList');
    list.addEventListener('click', onReviewClick);
    el('rematchBox').addEventListener('click', onRematchClick);
    refresh(true);
    loadReview();
  }

  // ── Whole library ──────────────────────────────────────────────────────────

  async function refresh(first = false) {
    clearTimeout(timer);
    if (!el('rematchBox')) return; // tab left
    let st;
    try { st = await CumuApi.get('/admin/matching/status'); } catch { timer = setTimeout(refresh, 5000); return; }
    if (!el('rematchBox')) return;
    if (first && !el('acoustidMsg').textContent) {
      if (!st.tool) message('acoustidMsg', 'Auf dem Server fehlt fpcalc (Paket libchromaprint-tools bzw. chromaprint). Ohne das erkennt cumu nur über Text.', 'error');
      else if (!st.keySet) message('acoustidMsg', 'Noch kein Key: Lieder werden nur über Titel und Künstler gesucht.');
    }
    const job = st.rematch;
    if (job.state === 'running' || job.state === 'applying') {
      const pct = job.total ? Math.round((job.done / job.total) * 100) : 0;
      el('rematchBox').innerHTML = job.state === 'applying' ? `<p class="${TEXT}">Wird übernommen…</p>` : `
        <div class="w-full h-2 rounded-full bg-border-subtle overflow-hidden mb-sm" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><div class="h-full bg-primary" style="width:${pct}%"></div></div>
        <p class="${TEXT} mb-sm">${num(job.done)} von ${num(job.total)} Liedern angehört. Du kannst die Seite verlassen, das läuft auf dem Server weiter.${job.pausedUntil ? ' Gerade Pause: ein Dienst ist nicht erreichbar, es geht von selbst weiter.' : ''}</p>
        <button type="button" data-do="discard" class="${SECONDARY}">Abbrechen</button>`;
      timer = setTimeout(refresh, 3000);
    } else if (job.state !== lastState) {
      if (job.state === 'ready') await showPreview();
      else {
        el('rematchBox').innerHTML = `
          ${job.state === 'done' ? `<p class="${TEXT} mb-sm">Zuletzt für ${num(job.applied)} Lieder übernommen. Backup: <span class="break-all">${esc(job.backup)}</span></p>` : ''}
          <button type="button" data-do="start" class="${PRIMARY}">Vorschau erstellen</button>`;
      }
    }
    lastState = job.state;
  }

  const line = (from, to) => (from === to ? esc(to || '—') : `<span class="line-through opacity-60">${esc(from || '—')}</span> → <span class="text-on-surface font-semibold">${esc(to || '—')}</span>`);

  async function showPreview() {
    const { counts, changes } = await CumuApi.get('/admin/rematch/preview');
    if (!counts || !el('rematchBox')) return;
    el('rematchBox').innerHTML = `
      <p class="font-body-sm text-body-sm text-on-surface mb-sm"><b>${num(counts.matched)}</b> von ${num(counts.total)} Liedern erkannt, <b>${num(counts.review)}</b> unsicher, <b>${num(counts.unmatched)}</b> nicht gefunden. <b>${num(counts.changed)}</b> würden sich ändern.</p>
      ${changes.length ? `<div class="max-h-[480px] overflow-auto border border-border-subtle rounded-lg mb-md">
        <table class="w-full text-left ${TEXT}"><thead><tr class="border-b border-border-subtle sticky top-0 bg-surface-bright"><th class="p-sm"><span class="sr-only">Übernehmen</span></th><th class="p-sm font-normal">Titel</th><th class="p-sm font-normal">Künstler</th><th class="p-sm font-normal">Album</th><th class="p-sm font-normal">Albumkünstler</th></tr></thead><tbody>
        ${changes.slice(0, SHOWN).map(c => `<tr class="border-b border-border-subtle last:border-0 align-top">
          <td class="p-sm"><input type="checkbox" checked data-song="${esc(c.id)}" aria-label="Änderung für ${esc(c.after.title)} übernehmen"></td>
          <td class="p-sm">${line(c.before.title, c.after.title)}</td><td class="p-sm">${line(c.before.artist, c.after.artist)}</td>
          <td class="p-sm">${line(c.before.album, c.after.album)}</td><td class="p-sm">${line(c.before.albumArtist, c.after.albumArtist)}</td></tr>`).join('')}
        </tbody></table></div>
        ${changes.length > SHOWN ? `<p class="${TEXT} mb-md">Gezeigt sind die ersten ${SHOWN} Änderungen, übernommen werden alle.</p>` : ''}` : ''}
      <div class="flex gap-sm flex-wrap">
        <button type="button" data-do="apply" class="${PRIMARY}">Übernehmen (mit Backup)</button>
        <button type="button" data-do="discard" class="${SECONDARY}">Verwerfen</button>
      </div>`;
  }

  function onRematchClick(event) {
    const button = event.target.closest('button[data-do]');
    if (!button) return;
    const action = button.dataset.do;
    const exclude = action === 'apply' ? [...el('rematchBox').querySelectorAll('input[data-song]:not(:checked)')].map(i => i.dataset.song) : undefined;
    button.disabled = true;
    message('rematchMsg', action === 'apply' ? 'Backup wird erstellt und die Zuordnung übernommen…' : '');
    attempt('rematchMsg', async () => {
      try {
        const res = await CumuApi.post(`/admin/rematch/${action}`, exclude ? { exclude } : {});
        if (res?.error) throw new Error(res.error);
        if (action === 'apply') { message('rematchMsg', 'Übernommen.', 'ok'); loadReview(); }
        lastState = null;
        await refresh();
      } finally { button.disabled = false; }
    });
  }

  // ── Songs to check ─────────────────────────────────────────────────────────

  async function loadReview() {
    const list = el('reviewList');
    if (!list) return;
    try {
      const { total, songs } = await CumuApi.get('/admin/matching/review');
      el('reviewCount').textContent = total ? `(${num(total)})` : '';
      if (!songs.length) { list.innerHTML = `<p class="${TEXT}">Nichts zu prüfen.</p>`; return; }
      list.innerHTML = songs.map(s => `
        <div class="border border-border-subtle rounded-lg p-md flex flex-col gap-sm" data-review="${esc(s.id)}">
          <div>
            <div class="font-body-lg text-body-lg text-on-surface font-semibold break-words">${esc(s.title)}</div>
            <div class="${TEXT} break-words">${esc([s.artist_name, s.album_title, time(s.duration), s.original_name || s.filename].filter(Boolean).join(' · '))}</div>
            <div class="${TEXT}">${esc(s.reason)}</div>
          </div>
          ${s.suggestions.map(g => `<button type="button" data-recording="${esc(g.recordingId)}" class="${SECONDARY} text-left">${esc(g.artist)} – ${esc(g.title)} <span class="text-text-muted">${esc([time(g.duration), g.info, g.score && `Klang ${g.score} %`].filter(Boolean).join(' · '))}</span></button>`).join('')}
          <div class="flex gap-md items-center flex-wrap">
            <button type="button" data-keep class="text-primary hover:underline font-body-sm text-body-sm">So lassen</button>
            <button type="button" class="text-primary hover:underline font-body-sm text-body-sm" onclick="navigate('song','edit:${esc(s.id)}')">Selbst bearbeiten</button>
            <span id="review-${esc(s.id)}" class="${TEXT}"></span>
          </div>
        </div>`).join('') + (total > songs.length ? `<p class="${TEXT}">Weitere ${num(total - songs.length)} Lieder erscheinen, wenn diese erledigt sind.</p>` : '');
    } catch (err) {
      list.innerHTML = `<p class="font-body-sm text-body-sm text-red-500">Liste konnte nicht geladen werden: ${esc(err.message)}</p>`;
    }
  }

  function onReviewClick(event) {
    const button = event.target.closest('button[data-recording], button[data-keep]');
    if (!button) return;
    const card = button.closest('[data-review]');
    const id = card.dataset.review;
    const buttons = card.querySelectorAll('button');
    buttons.forEach(b => { b.disabled = true; });
    message(`review-${id}`, 'Wird gespeichert…');
    attempt(`review-${id}`, async () => {
      try {
        const res = await CumuApi.post(`/admin/matching/review/${id}`, button.dataset.recording ? { recordingId: button.dataset.recording } : { keep: true });
        if (!res?.ok) throw new Error(res?.error || 'nicht gespeichert');
        card.remove();
        if (!el('reviewList').querySelector('[data-review]')) loadReview();
      } finally { buttons.forEach(b => { b.disabled = false; }); }
    });
  }

  return { render };
})();

window.CumuMatching = CumuMatching;
