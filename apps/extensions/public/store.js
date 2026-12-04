// TronBrowser extension store — client. Talks to /api/store. CSP-safe: no
// inline handlers, all wiring via addEventListener. Each page calls the init
// function matching its [data-page].
const API = '/api/store';

function esc(s) { const d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; }
function qs(name) { return new URLSearchParams(location.search).get(name); }
function initials(name) { return (name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0] || '').join('').toUpperCase(); }

// Logo if the listing has one (auto-ingested from the .crx icons), else initials.
// Most logos are transparent PNGs, so we render them CONTAINED (never cropped)
// and pick a light or dark backdrop from the logo's own luminance in
// hydrateIcons() — otherwise a transparent logo shows over the gradient avatar
// and looks muddy.
function avatar(ext, px) {
  const dim = px ? `width:${px}px;height:${px}px` : '';
  if (ext.iconUrl) return `<img class="avatar icon" data-icon src="${esc(ext.iconUrl)}" alt="" style="object-fit:contain;${dim}">`;
  return `<div class="avatar"${px ? ` style="${dim};font-size:20px"` : ''}>${esc(initials(ext.name))}</div>`;
}

// Choose 'dark' or 'light' backdrop for a (usually transparent) logo by the
// average luminance of its opaque pixels: a bright logo wants a dark tile, a
// dark logo a light tile. Returns null if unreadable (fully transparent / a
// CORS-tainted canvas), leaving the default neutral tile.
function backdropFor(img) {
  try {
    const s = 24;
    const c = document.createElement('canvas');
    c.width = s; c.height = s;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, s, s);
    const { data } = ctx.getImageData(0, 0, s, s);
    let lum = 0, wsum = 0;
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3] / 255;
      if (a < 0.1) continue;
      lum += (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) * a;
      wsum += a;
    }
    if (wsum === 0) return null;
    return lum / wsum > 140 ? 'dark' : 'light';
  } catch (_) {
    return 'dark'; // tainted canvas (remote icon) — dark suits the store theme
  }
}

function hydrateIcons(root) {
  root.querySelectorAll('img.avatar.icon[data-icon]').forEach((img) => {
    const apply = () => {
      const b = backdropFor(img);
      if (b) img.classList.add('icon-' + b);
      img.removeAttribute('data-icon');
    };
    if (img.complete && img.naturalWidth) apply();
    else img.addEventListener('load', apply, { once: true });
  });
}

// ── AI auto-ingest: paste a .crx URL, we fill the form + scan (no forms) ──
function renderScanResult(scan) {
  const c = scan.countsBySeverity || {};
  const chip = (sev, n) => (n ? `<span class="badge ${sev}">${n} ${sev}</span>` : '');
  const findings = (scan.findings || []).slice(0, 12)
    .map((f) => `<li><b>${esc(f.severity)}</b> ${esc(f.rule)} — ${esc(f.detail)}${f.file ? ` <span class="muted">(${esc(f.file)})</span>` : ''}</li>`).join('');
  const verdict = scan.green
    ? '<p class="success">✅ Green light — passes the security scan and can be published.</p>'
    : '<p class="error">⛔ Blocked — critical issues must be fixed before publishing.</p>';
  return `${verdict}
    <div class="meta">${chip('critical', c.critical)} ${chip('high', c.high)} ${chip('medium', c.medium)} ${chip('low', c.low)}</div>
    ${findings ? `<ul class="findings">${findings}</ul>` : '<p class="muted">No findings.</p>'}`;
}

function wireAutoIngest(form) {
  const wrap = document.createElement('div');
  wrap.className = 'panel';
  wrap.style.marginBottom = '14px';
  wrap.innerHTML = `<h2>1 · Auto-fill from your .crx ✨</h2>
    <p class="hint">Paste your published <code>.crx</code> URL — we read its manifest, icons, and code to fill everything below and run the security scan. A <b>green scan is required to publish</b>.</p>
    <div style="display:flex;gap:8px;align-items:flex-start">
      <input type="url" id="ingestUrl" placeholder="https://…/your-extension.crx" style="flex:1" />
      <button type="button" class="btn" id="ingestBtn">Ingest &amp; scan</button>
    </div>
    <div id="ingestPreview" style="display:flex;gap:12px;align-items:center;margin-top:10px"></div>
    <div id="ingestOut"></div>`;
  form.parentNode.insertBefore(wrap, form);

  const submitBtn = form.querySelector('button[type="submit"]');
  wrap.querySelector('#ingestBtn').addEventListener('click', async () => {
    const url = wrap.querySelector('#ingestUrl').value.trim();
    const out = wrap.querySelector('#ingestOut');
    const preview = wrap.querySelector('#ingestPreview');
    if (!url) { out.innerHTML = '<p class="error">Paste a .crx URL first.</p>'; return; }
    out.innerHTML = '<p class="muted">Reading .crx + scanning…</p>';
    try {
      const { listing, scan } = await api('/extensions/ingest', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ crxUrl: url }),
      });
      form.name.value = listing.name || '';
      form.summary.value = listing.summary || '';
      form.description.value = listing.description || '';
      form.manifest.value = listing.manifestJson || '';
      if (form.crxUrl) form.crxUrl.value = url;
      form.dataset.iconUrl = listing.iconDataUri || '';
      preview.innerHTML = `${listing.iconDataUri ? `<img src="${esc(listing.iconDataUri)}" alt="" style="width:48px;height:48px;border-radius:10px;object-fit:cover">` : ''}
        <div><b>${esc(listing.name)}</b> <span class="badge ver">v${esc(listing.version)}</span><br>
        <span class="muted">${(listing.permissions || []).length} permission(s)</span></div>`;
      out.innerHTML = renderScanResult(scan);
      if (submitBtn) submitBtn.disabled = !scan.green;
    } catch (e) {
      out.innerHTML = `<p class="error">${esc(e.message)}</p>`;
      if (submitBtn) submitBtn.disabled = true;
    }
  });
}


/* ── <dialog> modals ──────────────────────────────────────────────────────────
   alert/confirm/prompt render as browser chrome outside the page's styling and
   block the tab; a signing-key warning that looks like a phishing popup is not
   the place to ask for an irreversible decision. These resolve like the native
   calls they replace. */
function openModal(build) {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'modal';
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
      if (typeof dialog.close === 'function') dialog.close();
      else { dialog.removeAttribute('open'); dialog.dispatchEvent(new Event('close')); }
    };
    build(dialog, done);
    document.body.append(dialog);
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (!settled) { settled = true; resolve(undefined); }
    });
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.setAttribute('open', '');
  });
}

function modalShell(title, bodyHtml, actionsHtml) {
  return `<form method="dialog">
    <h2 class="modal-title">${esc(title)}</h2>
    ${bodyHtml}
    <div class="modal-actions">${actionsHtml}</div>
  </form>`;
}

function uiAlert(title, message) {
  return openModal((dialog, done) => {
    dialog.innerHTML = modalShell(title, message ? `<p class="modal-text">${esc(message)}</p>` : '',
      '<button type="button" class="btn" data-ok>OK</button>');
    dialog.querySelector('[data-ok]').addEventListener('click', () => done());
  });
}

function uiConfirm(title, message, { confirmLabel = 'Confirm', danger = false } = {}) {
  return openModal((dialog, done) => {
    dialog.innerHTML = modalShell(title, message ? `<p class="modal-text">${esc(message)}</p>` : '',
      `<button type="button" class="btn secondary" data-cancel>Cancel</button>
       <button type="button" class="btn${danger ? ' danger' : ''}" data-ok>${esc(confirmLabel)}</button>`);
    dialog.querySelector('[data-cancel]').addEventListener('click', () => done(false));
    dialog.querySelector('[data-ok]').addEventListener('click', () => done(true));
  }).then((v) => v === true);
}


/* ---------- signing passphrase (seal v2) ----------
   Signing keys are sealed under a passphrase only the publisher knows
   (seal.js). We derive the data key here and send only that, with the one
   request that needs it. The passphrase never leaves this page. */
function uiSecret(title, message, fields, { confirmLabel = 'Continue' } = {}) {
  return openModal((dialog, done) => {
    const inputs = fields.map((f, i) =>
      `<input class="acct-select" data-f="${i}" type="${f.type || 'password'}" placeholder="${esc(f.placeholder)}" autocomplete="${f.type === 'text' ? 'off' : 'current-password'}">`).join('');
    dialog.innerHTML = modalShell(title, `${message ? `<p class="modal-text">${esc(message)}</p>` : ''}${inputs}`,
      `<button type="button" class="btn secondary" data-cancel>Cancel</button>
       <button type="button" class="btn" data-ok>${esc(confirmLabel)}</button>`);
    dialog.querySelector('[data-cancel]').addEventListener('click', () => done(null));
    dialog.querySelector('[data-ok]').addEventListener('click', () =>
      done(fields.map((_, i) => dialog.querySelector(`[data-f="${i}"]`).value)));
  });
}

let sealLib;
function loadSealLib() {
  if (globalThis.TronSeal) return Promise.resolve(globalThis.TronSeal);
  if (!sealLib) {
    sealLib = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = '/store/seal.js';
      el.onload = () => resolve(globalThis.TronSeal);
      el.onerror = () => reject(new Error('could not load seal.js'));
      document.head.append(el);
    });
  }
  return sealLib;
}

/** The publisher's data key (base64), setting up a passphrase on first use. null = cancelled. */
async function signingDek() {
  const T = await loadSealLib();
  const { userId, seal } = await api('/publisher/seal');
  if (!seal) {
    const v = await uiSecret('Set a signing passphrase',
      'Your signing keys are sealed under this passphrase. The store keeps no key that can open them, so it signs a release only while you are here. If you lose both this passphrase and the recovery key, your listing can never ship a signed update again.',
      [{ placeholder: 'Passphrase (10+ characters)' }, { placeholder: 'Repeat passphrase' }], { confirmLabel: 'Set passphrase' });
    if (!v) return null;
    if (v[0] !== v[1]) throw new Error('The two passphrases differ.');
    const made = await T.createSeal(v[0], userId);
    const r = await api('/publisher/seal', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ seal: made.seal, dek: made.dek }),
    });
    await uiAlert('Save your recovery key (shown once)',
      `${made.recoveryKey}\n\nIt is the only way back in if the passphrase is lost.` +
      (r.migrated ? ` ${r.migrated} existing key(s) moved under your passphrase.` : ''));
    return made.dek;
  }
  const v = await uiSecret('Signing passphrase', 'Needed to sign this release. Or paste your recovery key in the second box.',
    [{ placeholder: 'Passphrase' }, { placeholder: 'Recovery key (optional)', type: 'text' }], { confirmLabel: 'Unlock' });
  if (!v) return null;
  return v[1] ? T.unlock(seal, v[1], userId, { recovery: true }) : T.unlock(seal, v[0], userId);
}

/** Choose from a fixed set — a <select> beats asking someone to type a keyword. */
function uiChoose(title, message, options, { confirmLabel = 'Submit' } = {}) {
  return openModal((dialog, done) => {
    const opts = options.map((o) => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('');
    dialog.innerHTML = modalShell(title,
      `${message ? `<p class="modal-text">${esc(message)}</p>` : ''}<select class="acct-select" data-choice>${opts}</select>`,
      `<button type="button" class="btn secondary" data-cancel>Cancel</button>
       <button type="button" class="btn" data-ok>${esc(confirmLabel)}</button>`);
    dialog.querySelector('[data-cancel]').addEventListener('click', () => done(null));
    dialog.querySelector('[data-ok]').addEventListener('click', () => done(dialog.querySelector('[data-choice]').value));
  });
}

async function api(path, opts = {}) {
  const res = await fetch(API + path, { credentials: 'include', ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { data, status: res.status });
  return data;
}

function scanBadge(scan) {
  if (!scan) return '<span class="badge pending">scan queued</span>';
  if (scan.status === 'done') {
    // One story: the safety score (higher is safer), then what pulled it down.
    const sev = scan.severity || 'clean';
    const score = scan.score != null ? `${scan.score}/100` : '';
    const n = scan.counts ? scan.counts[sev] : 0;
    const why = sev === 'clean' ? 'no findings' : n ? `${n} ${sev}` : sev;
    return `<span class="badge ${esc(sev)}" title="Safety score, higher is safer. Worst finding: ${esc(sev)}">🛡 ${esc(score)} · ${esc(why)}</span>`;
  }
  if (scan.status === 'skipped') return '<span class="badge skipped">unscanned</span>';
  if (scan.status === 'error') return '<span class="badge high">scan error</span>';
  return `<span class="badge ${esc(scan.status)}">scan ${esc(scan.status)}</span>`;
}

/* ---------- security report (listing page) ----------
   A score ring, a bar per severity, what each permission means and every
   finding. All inline SVG and classes: the page's CSP allows no inline script. */
const SEV_ORDER = ['critical', 'high', 'medium', 'low'];
const SEV_LABEL = { critical: 'Critical', high: 'High', medium: 'Medium', low: 'Low', clean: 'Clean' };

function scoreRing(score, sev) {
  const r = 52;
  const c = 2 * Math.PI * r;
  const filled = (Math.max(0, Math.min(100, score)) / 100) * c;
  return `<svg class="ring ${esc(sev)}" viewBox="0 0 128 128" role="img" aria-label="Safety score ${score} out of 100">
    <circle class="ring-track" cx="64" cy="64" r="${r}" fill="none" stroke-width="12"></circle>
    <circle class="ring-fill" cx="64" cy="64" r="${r}" fill="none" stroke-width="12" stroke-linecap="round"
      stroke-dasharray="${filled.toFixed(1)} ${(c - filled).toFixed(1)}" transform="rotate(-90 64 64)"></circle>
    <text class="ring-num" x="64" y="62" text-anchor="middle" dominant-baseline="middle">${score}</text>
    <text class="ring-of" x="64" y="88" text-anchor="middle">out of 100</text>
  </svg>`;
}

function severityBars(counts) {
  const max = Math.max(1, ...SEV_ORDER.map((s) => counts[s] || 0));
  return `<div class="sevbars">${SEV_ORDER.map((s) => {
    const n = counts[s] || 0;
    const pct = n ? Math.max(6, Math.round((n / max) * 100)) : 0;
    return `<div class="sevbar ${s}${n ? '' : ' zero'}">
      <span class="sevbar-label">${SEV_LABEL[s]}</span>
      <span class="sevbar-track"><span class="sevbar-fill" style="width:${pct}%"></span></span>
      <span class="sevbar-n">${n}</span>
    </div>`;
  }).join('')}</div>`;
}

function reportVerdict(scan) {
  const c = scan.counts || {};
  if (c.critical) return { cls: 'critical', head: 'Blocked', text: `${c.critical} critical finding${c.critical > 1 ? 's' : ''}: this bundle does something no extension should, and cannot be published.` };
  if (c.high) return { cls: 'high', head: 'Passed, with powerful access', text: `Nothing blocking was found. ${c.high} high finding${c.high > 1 ? 's' : ''} below: access or code that is legitimate for some extensions and worth a look before you install.` };
  if (c.medium || c.low) return { cls: 'medium', head: 'Passed', text: 'Nothing blocking was found. The findings below are ordinary things extensions do, listed so you know.' };
  return { cls: 'clean', head: 'Passed, nothing found', text: 'No risky code patterns and no broad permissions were found in this bundle.' };
}

function securityReport(ext) {
  const scan = ext.scan;
  if (!scan) return '<section class="report"><h3>Security report</h3><p class="muted">The scan is queued. Reload in a minute.</p></section>';
  if (scan.status !== 'done') {
    const why = scan.status === 'skipped' ? 'This release has not been scanned.' : scan.status === 'error' ? 'The scan could not read this bundle.' : `Scan ${esc(scan.status)}.`;
    return `<section class="report"><h3>Security report</h3><p class="muted">${why}</p></section>`;
  }
  const v = reportVerdict(scan);
  const findings = scan.findings || [];
  const notes = ext.version?.permissionNotes || [];
  const when = scan.scannedAt ? ` · scanned ${esc(String(scan.scannedAt).slice(0, 10))}` : '';
  const findingRows = findings.length
    ? `<ul class="findings">${findings.map((f) => `<li class="finding ${esc(f.severity)}">
        <span class="sevtag ${esc(f.severity)}">${SEV_LABEL[f.severity] || esc(f.severity)}</span>
        <span class="finding-text">${esc(f.detail)}${f.file ? ` <code>${esc(f.file)}</code>` : ''}</span>
      </li>`).join('')}</ul>`
    : '<p class="muted">No findings.</p>';
  const permRows = notes.length
    ? `<ul class="findings">${notes.map((p) => `<li class="finding ${esc(p.risk)}">
        <span class="sevtag ${esc(p.risk)}">${SEV_LABEL[p.risk] || esc(p.risk)}</span>
        <span class="finding-text"><code>${esc(p.permission)}</code> ${esc(p.note)}</span>
      </li>`).join('')}</ul>`
    : '<p class="muted">This extension asks for no permissions.</p>';
  return `<section class="report" id="security">
    <h3>Security report</h3>
    <div class="report-top">
      <div class="report-ring">${scoreRing(scan.score ?? 0, scan.severity || 'clean')}<div class="ring-cap">safety score</div></div>
      <div class="report-main">
        <p class="verdict ${v.cls}"><strong>${esc(v.head)}</strong></p>
        <p class="report-text">${esc(v.text)}</p>
        ${severityBars(scan.counts || {})}
      </div>
    </div>
    <h4>Findings (${findings.length})</h4>
    ${findingRows}
    <h4>What it can access (${notes.length})</h4>
    ${permRows}
    <p class="hint">How the score works: it starts at 100 and each finding takes points off (critical 60, high 15, medium 5, low 1). A critical finding blocks publishing. The scan reads the bundle's code and its requested permissions; it is an automated check, not a manual audit${when}.</p>
  </section>`;
}

function card(ext) {
  const ver = ext.version ? `<span class="badge ver">v${esc(ext.version.version)}</span>` : '';
  const flags = ext.flags > 0 ? `<span class="badge flag" title="community flags">⚑ ${ext.flags}</span>` : '';
  return `<a class="card" href="/store/extension.html?slug=${encodeURIComponent(ext.slug)}">
    <div class="top">
      ${avatar(ext)}
      <div><h3>${esc(ext.name)}</h3></div>
    </div>
    <p class="summary">${esc(ext.summary || '')}</p>
    <div class="meta">${ver} ${scanBadge(ext.scan)} ${flags}</div>
  </a>`;
}

/* ---------- browse (index.html) ---------- */
async function initBrowse() {
  const grid = document.getElementById('grid');
  const input = document.getElementById('q');
  const empty = document.getElementById('empty');
  async function load(q) {
    grid.innerHTML = '<p class="muted">Loading…</p>';
    try {
      const { extensions } = await api(`/extensions${q ? `?q=${encodeURIComponent(q)}` : ''}`);
      if (!extensions.length) { grid.innerHTML = ''; empty.classList.remove('hidden'); return; }
      empty.classList.add('hidden');
      grid.innerHTML = extensions.map(card).join('');
      hydrateIcons(grid);
    } catch (e) {
      grid.innerHTML = `<p class="error">Couldn't load extensions: ${esc(e.message)}</p>`;
    }
  }
  let t;
  input.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => load(input.value.trim()), 250); });
  load('');
}

/* Owner-only listing editor. Publishing a new build refreshes the bundle but
   not the words around it, so without this a listing keeps describing whatever
   the extension did the day it was created. */
function editForm(ext) {
  return `
  <form class="panel hidden" id="editForm" style="margin-top:18px">
    <h3 style="margin-top:0">Edit listing</h3>
    <p class="hint">Only you can see this. Bundle and version come from your next publish — this is the copy around it.</p>
    <div class="field"><label>Name *</label><input type="text" name="name" required value="${esc(ext.name)}" /></div>
    <div class="field"><label>Summary <span class="hint">(one line, shown on the browse grid)</span></label><input type="text" name="summary" value="${esc(ext.summary || '')}" /></div>
    <div class="field"><label>Description</label><textarea name="description" style="min-height:160px">${esc(ext.description || '')}</textarea></div>
    <div class="field"><label>Source / homepage</label><input type="url" name="homepageUrl" value="${esc(ext.homepageUrl || '')}" /></div>
    <div class="row">
      <button class="btn" type="submit">Save changes</button>
      <button class="btn ghost" type="button" id="editCancel">Cancel</button>
    </div>
    <p id="editOut" style="margin:12px 0 0"></p>
  </form>`;
}

function wireEditForm(ext, rerender) {
  const btn = document.getElementById('editBtn');
  const form = document.getElementById('editForm');
  if (!btn || !form) return;

  btn.addEventListener('click', () => {
    form.classList.toggle('hidden');
    if (!form.classList.contains('hidden')) form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  });
  document.getElementById('editCancel').addEventListener('click', () => form.classList.add('hidden'));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = document.getElementById('editOut');
    const save = form.querySelector('button[type="submit"]');
    const fd = new FormData(form);
    // Blank optional fields clear the column; a blank name is rejected server-side.
    const body = {
      name: String(fd.get('name') || '').trim(),
      summary: String(fd.get('summary') || '').trim() || null,
      description: String(fd.get('description') || '').trim() || null,
      homepageUrl: String(fd.get('homepageUrl') || '').trim() || null,
    };
    save.disabled = true;
    out.innerHTML = '<span class="muted">Saving…</span>';
    try {
      await api(`/extensions/${encodeURIComponent(ext.id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      out.innerHTML = '<span class="success">Saved — listing updated.</span>';
      await rerender();
    } catch (err) {
      out.innerHTML = `<span class="error">${esc(err.message)}</span>`;
      save.disabled = false;
    }
  });
}

/* ---------- detail (extension.html) ---------- */
async function initDetail() {
  const slug = qs('slug');
  const root = document.getElementById('detail');
  if (!slug) { root.innerHTML = '<p class="error">No extension specified.</p>'; return; }
  if (qs('paid')) document.getElementById('paidNote')?.classList.remove('hidden');
  if (qs('canceled')) document.getElementById('canceledNote')?.classList.remove('hidden');
  try {
    await renderDetail(slug, root);
  } catch (e) {
    root.innerHTML = `<p class="error">${e.status === 404 ? 'Extension not found.' : esc(e.message)}</p>`;
  }
}

async function renderDetail(slug, root) {
  {
    const ext = await api(`/extensions/${encodeURIComponent(slug)}`);
    const v = ext.version;
    const perms = (v?.permissions || []).map((p) => `<span class="perm">${esc(p)}</span>`).join('') || '<span class="muted">none requested</span>';
    // installUrl is the signed .crx once the listing has a signing key; without
    // one the browser can only download a .zip for manual sideloading.
    const dl = ext.installUrl || (v ? `${API}/extensions/${encodeURIComponent(ext.slug)}/download` : '#');
    root.innerHTML = `
      <div class="top" style="gap:16px;margin-bottom:8px">
        ${avatar(ext, 56)}
        <div>
          <h1 style="margin:0">${esc(ext.name)}</h1>
          <p class="muted" style="margin:4px 0 0">${esc(ext.summary || '')}</p>
        </div>
      </div>
      <div class="meta" style="margin:14px 0">
        ${v ? `<span class="badge ver">v${esc(v.version)}</span>` : ''}
        <span class="badge">MV${esc(v?.manifestVersion || 3)}</span>
        ${scanBadge(ext.scan)}
        ${ext.flags > 0 ? `<span class="badge flag">⚑ ${ext.flags} flag(s)</span>` : ''}
      </div>
      <div class="row" style="margin:18px 0">
        <a class="btn" id="installBtn" href="${esc(dl)}">${ext.crxId ? '⬇ Install' : '⬇ Download .zip (sideload)'}</a>
        <a class="btn secondary" href="/store/install-guide.html">How to install</a>
        <button class="btn ghost" id="flagBtn">⚑ Report</button>
        ${ext.isOwner && ext.status !== 'live' ? '<button class="btn" id="payBtn">Pay $1 to list</button>' : ''}
        ${ext.isOwner ? '<button class="btn secondary" id="editBtn">✎ Edit listing</button>' : ''}
        ${ext.isOwner ? '<button class="btn ghost" id="rescanBtn">🛡 Re-scan</button>' : ''}
        ${ext.isOwner && !ext.crxId ? '<button class="btn ghost" id="keyBtn">🔑 Generate signing key</button>' : ''}
        ${ext.isOwner && ext.crxId ? '<button class="btn ghost" id="signBtn">✍ Sign latest release</button>' : ''}
      </div>
      ${ext.isOwner && !ext.crxId ? `<p class="hint">This listing has no signing key, so Install hands over a .zip that has to be sideloaded. Generating one lets the store serve a signed .crx that installs in one click and auto-updates. The key sets the extension id permanently and can't be rotated.</p>` : ''}
      ${ext.crxId ? `<p class="hint">Extension ID: <code>${esc(ext.crxId)}</code></p>` : ''}
      ${ext.isOwner ? editForm(ext) : ''}
      ${ext.homepageUrl ? `<p class="hint">Homepage: <a href="${esc(ext.homepageUrl)}" rel="noopener noreferrer">${esc(ext.homepageUrl)}</a></p>` : ''}
      ${securityReport(ext)}
      <h3>Permissions</h3>
      <div class="perms">${perms}</div>
      <h3>Description</h3>
      <p>${esc(ext.description || 'No description provided.')}</p>
      <h3>Auto-update</h3>
      <p class="hint">Chromium auto-updates this extension from its <code>update_url</code>:</p>
      <pre>${esc(ext.updateUrl)}</pre>`;
    hydrateIcons(root);

    document.getElementById('flagBtn').addEventListener('click', async () => {
      const reason = await uiChoose('Report this extension', 'What is wrong with it?', [
        { value: 'malware', label: 'Malware or malicious code' },
        { value: 'privacy', label: 'Privacy violation' },
        { value: 'broken', label: "Broken — doesn't work" },
        { value: 'spam', label: 'Spam or misleading listing' },
        { value: 'other', label: 'Something else' },
      ], { confirmLabel: 'Report' });
      if (!reason) return;
      try {
        await api(`/extensions/${encodeURIComponent(ext.slug)}/flag`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reason }) });
        await uiAlert('Thanks', 'Flagged for review.');
      } catch (e) { await uiAlert('Could not flag', e.message); }
    });

    wireEditForm(ext, () => renderDetail(slug, root));

    document.getElementById('keyBtn')?.addEventListener('click', async (e) => {
      const go = await uiConfirm(
        'Generate a signing key?',
        'The key permanently sets this extension\u2019s ID. It cannot be rotated later without every existing install having to be redone.',
        { confirmLabel: 'Generate key', danger: true },
      );
      if (!go) return;
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '🔑 Generating…';
      try {
        const dek = await signingDek();
        if (!dek) { btn.disabled = false; btn.textContent = '🔑 Generate signing key'; return; }
        const { crxId } = await api(`/extensions/${encodeURIComponent(ext.id)}/signing-key`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dek }),
        });
        await uiAlert('Signing key created', `Extension ID: ${crxId} — Install now serves a signed .crx.`);
        await renderDetail(slug, root);
      } catch (err) {
        await uiAlert('Could not generate key', err.message);
        btn.disabled = false;
        btn.textContent = '🔑 Generate signing key';
      }
    });

    document.getElementById('signBtn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const dek = await signingDek();
        if (!dek) return;
        const r = await api(`/extensions/${encodeURIComponent(ext.id)}/sign`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ dek }),
        });
        await uiAlert('Signed', `v${r.version} is now the installable .crx.`);
      } catch (err) {
        await uiAlert('Could not sign', err.message);
      } finally {
        btn.disabled = false;
      }
    });

    // Scans are recorded at publish time, so a listing published before its
    // bundle could be scanned needs one re-run to earn a badge.
    document.getElementById('payBtn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      const pay = await startListingCheckout(ext.id);
      if (pay.checkoutUrl) { location.href = pay.checkoutUrl; return; }
      btn.disabled = false;
      await uiConfirm('Payment', pay.alreadyLive ? 'This listing is already paid.' : `Payment could not be started: ${pay.error || 'unknown'}`, { confirmLabel: 'OK' });
    });
    document.getElementById('rescanBtn')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = '🛡 Scanning…';
      try {
        await api(`/extensions/${encodeURIComponent(ext.id)}/rescan`, { method: 'POST' });
        await renderDetail(slug, root);
      } catch (err) {
        await uiAlert('Could not scan', err.message);
        btn.disabled = false;
        btn.textContent = '🛡 Re-scan';
      }
    });
  }
}

/* ---------- submit (submit.html) ---------- */
let SCP_TARGET = 'files@files.profullstack.com';

async function renderPublisher() {
  const box = document.getElementById('pubStatus');
  const form = document.getElementById('submitForm');
  const { publisher, scpTarget } = await api('/publisher');
  if (scpTarget) { SCP_TARGET = scpTarget; document.getElementById('scpTarget').textContent = scpTarget; }
  if (publisher && publisher.provisioned) {
    box.innerHTML = `<p class="success">Upload key ready ✓ — member <b>${esc(publisher.handle)}</b> (${esc(publisher.fingerprint || '')})</p>
      <p class="hint">Upload to <code>${esc(SCP_TARGET)}:/public/extensions/&lt;slug&gt;/</code> with your key.</p>`;
    form.classList.remove('hidden');
    return;
  }
  if (publisher && !publisher.provisioned) {
    box.innerHTML = `<p class="hint">Key saved for <b>${esc(publisher.handle)}</b> — provisioning is finishing. You can fill out the listing below.</p>`;
    form.classList.remove('hidden');
    return;
  }
  box.innerHTML = `
    <p class="hint">Register an SSH key so you can upload bundles. Paste your public key, or have one generated.</p>
    <div class="field"><label>Handle (your member name)</label><input type="text" id="pubHandle" placeholder="acme" /></div>
    <div class="field"><label>SSH public key</label><textarea id="pubKey" placeholder="ssh-ed25519 AAAA… you@host"></textarea></div>
    <button class="btn" id="pubSave">Register key</button>
    <button class="btn secondary" id="pubGen">Generate one for me</button>`;
  document.getElementById('pubSave').addEventListener('click', () => savePublisher(false));
  document.getElementById('pubGen').addEventListener('click', () => savePublisher(true));
}

async function savePublisher(generate) {
  const box = document.getElementById('pubStatus');
  const handle = document.getElementById('pubHandle')?.value.trim();
  const pubkey = document.getElementById('pubKey')?.value.trim();
  try {
    const r = await api('/publisher/key', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle, pubkey: generate ? '' : pubkey, generate }),
    });
    if (r.privateKey) {
      box.innerHTML = `<p class="success">Key generated for <b>${esc(r.handle)}</b>. Save this private key now — it is shown only once:</p>
        <pre>${esc(r.privateKey)}</pre>
        <p class="hint">Store it at <code>~/.ssh/id_ed25519</code> (chmod 600). Then upload with <code>scp -i ~/.ssh/id_ed25519 …</code></p>
        <button class="btn" id="pubDone">Continue</button>`;
      document.getElementById('pubDone').addEventListener('click', renderPublisher);
      document.getElementById('submitForm').classList.remove('hidden');
      return;
    }
    await renderPublisher();
  } catch (e) {
    box.innerHTML += `<p class="error">${esc(e.message)}</p>`;
  }
}

async function initSubmit() {
  const form = document.getElementById('submitForm');
  const out = document.getElementById('submitOut');
  const me = await fetch('/api/auth/me', { credentials: 'include' }).then((r) => r.json()).catch(() => ({ signedIn: false }));
  if (!me.signedIn) {
    out.innerHTML = `<p class="error">You must <a href="/login?redirect=/store/submit.html">sign in</a> to publish.</p>`;
    document.getElementById('pubPanel').classList.add('hidden');
    form.classList.add('hidden');
    return;
  }
  await renderPublisher();
  wireAutoIngest(form);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    out.innerHTML = '<p class="muted">Working…</p>';
    const fd = new FormData(form);
    let manifest;
    try { manifest = JSON.parse(fd.get('manifest')); }
    catch { out.innerHTML = '<p class="error">manifest.json is not valid JSON.</p>'; return; }
    const files = {};
    if (fd.get('crxFile')) files.crx = fd.get('crxFile').trim();
    if (fd.get('zipFile')) files.zip = fd.get('zipFile').trim();
    const urls = { bundleUrl: fd.get('bundleUrl') || null, crxUrl: fd.get('crxUrl') || null };
    try {
      // 1) create draft (this assigns the slug we need for the upload path)
      const draft = await api('/extensions', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: fd.get('name'), summary: fd.get('summary'), description: fd.get('description'), homepageUrl: fd.get('homepageUrl'), iconUrl: form.dataset.iconUrl || null }),
      });

      // If uploading to files.profullstack.com, pause so they can scp to the
      // real slug path first; then finish. If they linked URLs, go straight on.
      if ((files.crx || files.zip) && !urls.crxUrl && !urls.bundleUrl) {
        out.innerHTML = `<p class="success">Draft created: <b>${esc(draft.slug)}</b>. Upload your bundle, then finish:</p>
          <pre>scp ${esc(files.crx || files.zip)} ${esc(SCP_TARGET)}:/public/extensions/${esc(draft.slug)}/</pre>
          <button class="btn" id="finishBtn">I've uploaded — validate &amp; pay $1 →</button>`;
        document.getElementById('finishBtn').addEventListener('click', () => finishPublish(draft, manifest, files, urls, out));
        return;
      }
      await finishPublish(draft, manifest, files, urls, out);
    } catch (err) {
      const extra = err.data?.errors ? '<br>• ' + err.data.errors.map(esc).join('<br>• ') : '';
      out.innerHTML = `<p class="error">${esc(err.message)}${extra}</p>`;
    }
  });
}

// Submit the MV3 version (HEAD-checks uploaded files) then start payment.
async function finishPublish(draft, manifest, files, urls, out) {
  try {
    out.innerHTML = '<p class="muted">Validating…</p>';
    const ver = await api(`/extensions/${draft.id}/versions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        manifest,
        files: (files.crx || files.zip) ? files : undefined,
        bundleUrl: urls.bundleUrl, crxUrl: urls.crxUrl, source: 'upload',
      }),
    });
    const warn = (ver.warnings || []).length ? `<p class="hint">⚠ ${ver.warnings.map(esc).join('<br>⚠ ')}</p>` : '';
    out.innerHTML = `<p class="success">Validated MV3 ✓ (v${esc(ver.version)}). Starting payment…</p>${warn}`;
    const pay = await startListingCheckout(draft.id);
    if (pay.checkoutUrl) { location.href = pay.checkoutUrl; return; }
    out.innerHTML += `<p class="error">Payment could not be started: ${esc(pay.error || 'unknown')}</p>`;
  } catch (err) {
    const extra = err.data?.errors ? '<br>• ' + err.data.errors.map(esc).join('<br>• ') : '';
    out.innerHTML = `<p class="error">${esc(err.message)}${extra}</p>`;
  }
}

// The $1 listing fee: the API makes a CoinPay hosted checkout session and we
// send the publisher there (any coin or PayPal); CoinPay's webhook lists it.
async function startListingCheckout(extId) {
  return api(`/extensions/${encodeURIComponent(extId)}/checkout`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }).catch((err) => err.data || { error: err.message });
}

/* ---------- tabs (install-guide.html) ---------- */
function initTabs() {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.getAttribute('data-tab');
      document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === tab));
      document.querySelectorAll('.tabpane').forEach((p) => p.classList.toggle('active', p.id === target));
    });
  });
}

/* ---------- global header: Sign in vs account dropdown (all pages) ---------- */
async function initHeaderAuth() {
  const bar = document.getElementById('acctbar');
  if (!bar) return;
  let me;
  try { me = await fetch('/api/auth/me', { credentials: 'include' }).then((r) => r.json()); }
  catch { return; }
  if (!me || !me.signedIn) return; // default "Sign in" link stays
  const label = me.email || (me.id ? me.id.slice(0, 8) : 'Account');
  bar.innerHTML =
    `<div class="account">
       <button class="acct-btn" id="acctBtn" aria-haspopup="true" aria-expanded="false">${esc(label)} ▾</button>
       <div class="acct-menu" id="acctMenu" hidden>
         <a href="/store/submit.html">Publish</a>
         <a href="/settings">Settings</a>
         <a href="#" id="signout">Sign out</a>
       </div>
     </div>`;
  const btn = document.getElementById('acctBtn');
  const menu = document.getElementById('acctMenu');
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = menu.hasAttribute('hidden');
    menu.toggleAttribute('hidden', !open);
    btn.setAttribute('aria-expanded', String(open));
  });
  document.addEventListener('click', () => menu.setAttribute('hidden', ''));
  document.getElementById('signout').addEventListener('click', async (e) => {
    e.preventDefault();
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'include' });
    location.reload();
  });
}

document.addEventListener('DOMContentLoaded', () => {
  const page = document.body.getAttribute('data-page');
  if (page === 'browse') initBrowse();
  else if (page === 'detail') initDetail();
  else if (page === 'submit') initSubmit();
  initTabs();
  initHeaderAuth();
});
