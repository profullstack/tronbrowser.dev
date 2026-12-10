/**
 * Functions that run inside the page, as source text: the package compiles
 * without DOM types, and CDP wants source anyway. `this` is the element for
 * the ones passed to Runtime.callFunctionOn.
 */

/** Expression: elements for a selector (css, text=, xpath=), piercing open shadow roots. */
export function queryExpr(selector: string): string {
  return `(() => {
  const sel = ${JSON.stringify(selector)};
  const roots = [document];
  for (let i = 0; i < roots.length; i++) for (const el of roots[i].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  const all = (css) => roots.flatMap((r) => [...r.querySelectorAll(css)]);
  if (sel.startsWith('xpath=') || sel.startsWith('//')) {
    const it = document.evaluate(sel.replace(/^xpath=/, ''), document, null, 7, null);
    return Array.from({ length: it.snapshotLength }, (_, i) => it.snapshotItem(i));
  }
  if (sel.startsWith('text=')) {
    const raw = sel.slice(5).trim();
    const exact = /^".*"$/.test(raw);
    const want = (exact ? raw.slice(1, -1) : raw).toLowerCase();
    const norm = (el) => (el.innerText ?? el.textContent ?? '').replace(/\\s+/g, ' ').trim().toLowerCase();
    const hits = all('*').filter((el) => !/^(HTML|HEAD|BODY|TITLE|SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(el.tagName) && (exact ? norm(el) === want : norm(el).includes(want)));
    const set = new Set(hits);
    for (const el of hits) for (let p = el.parentNode; p; p = p.parentNode || p.host) set.delete(p);
    for (const b of all('input[type=button],input[type=submit]')) if (exact ? b.value.toLowerCase() === want : b.value.toLowerCase().includes(want)) set.add(b);
    return [...set];
  }
  return all(sel.replace(/^css=/, ''));
})()`;
}

/** Expression: elements found the way a person describes them. */
export function findExpr(by: string, value: string, name: string | undefined, exact: boolean): string {
  return `(() => {
  const by = ${JSON.stringify(by)}, value = ${JSON.stringify(value)}, wantName = ${JSON.stringify(name ?? null)}, exact = ${exact};
  const roots = [document];
  for (let i = 0; i < roots.length; i++) for (const el of roots[i].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
  const all = (css) => roots.flatMap((r) => [...r.querySelectorAll(css)]);
  const squash = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const hit = (s, w) => (exact ? squash(s) === squash(w) : squash(s).toLowerCase().includes(squash(w).toLowerCase()));
  const vis = (el) => { const r = el.getBoundingClientRect(); const st = getComputedStyle(el); return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
  const labels = (el) => {
    const out = [];
    if (el.getAttribute('aria-label')) out.push(el.getAttribute('aria-label'));
    for (const id of (el.getAttribute('aria-labelledby') || '').split(/\\s+/)) { const n = id && el.ownerDocument.getElementById(id); if (n) out.push(n.textContent); }
    for (const l of el.labels || []) out.push(l.textContent);
    return out;
  };
  const accName = (el) => squash(labels(el)[0] || el.getAttribute('alt') || (/^(INPUT)$/.test(el.tagName) && /^(submit|button|reset)$/.test(el.type) ? el.value : '') || el.innerText || el.getAttribute('title') || el.getAttribute('placeholder') || '');
  const IMPLICIT = { link: 'a[href],area[href]', button: 'button,summary,input[type=button],input[type=submit],input[type=reset],input[type=image]', heading: 'h1,h2,h3,h4,h5,h6', textbox: 'textarea,input:not([type]),input[type=text],input[type=email],input[type=url],input[type=tel],input[type=password]', searchbox: 'input[type=search]', checkbox: 'input[type=checkbox]', radio: 'input[type=radio]', combobox: 'select:not([multiple])', listbox: 'select[multiple]', option: 'option', slider: 'input[type=range]', spinbutton: 'input[type=number]', img: 'img', list: 'ul,ol', listitem: 'li', table: 'table', row: 'tr', cell: 'td', columnheader: 'th', navigation: 'nav', main: 'main', banner: 'header', contentinfo: 'footer', form: 'form', dialog: 'dialog', article: 'article', region: 'section' };
  let els;
  if (by === 'role') {
    const implicit = IMPLICIT[value] ? all(IMPLICIT[value]).filter((el) => !el.hasAttribute('role')) : [];
    els = [...new Set([...all('[role="' + CSS.escape(value) + '"]'), ...implicit])];
    els.sort((a, b) => (a.compareDocumentPosition(b) & 4 ? -1 : 1));
    if (wantName !== null) els = els.filter((el) => hit(accName(el), wantName));
  } else if (by === 'label') els = all('input,select,textarea,button,[contenteditable],[role]').filter((el) => labels(el).some((l) => hit(l, value)));
  else if (by === 'placeholder') els = all('[placeholder]').filter((el) => hit(el.getAttribute('placeholder'), value));
  else if (by === 'alt') els = all('[alt]').filter((el) => hit(el.getAttribute('alt'), value));
  else if (by === 'title') els = all('[title]').filter((el) => hit(el.getAttribute('title'), value));
  else if (by === 'testid') els = all('[data-testid],[data-test-id],[data-test]').filter((el) => (el.dataset.testid ?? el.dataset.testId ?? el.dataset.test) === value);
  else els = [];
  const seen = els.filter(vis);
  return seen.length ? seen : els;
})()`;
}

/** callFunctionOn(element): can it be acted on, and where is its middle (frame coordinates). */
export const ACTIONABLE = `function () {
  const el = this;
  if (!el.isConnected) return { ok: false, code: 'detached' };
  // 'instant': a page with scroll-behavior:smooth is otherwise measured mid-scroll.
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = [...el.getClientRects()].find((x) => x.width > 0 && x.height > 0);
  const st = getComputedStyle(el);
  if (!r || st.visibility === 'hidden' || st.display === 'none') return { ok: false, code: 'not_visible' };
  if (el.disabled || el.closest('fieldset[disabled]') || el.getAttribute('aria-disabled') === 'true') return { ok: false, code: 'disabled' };
  const x = Math.min(Math.max(r.left + r.width / 2, 1), innerWidth - 1), y = Math.min(Math.max(r.top + r.height / 2, 1), innerHeight - 1);
  let hit = document.elementFromPoint(x, y);
  while (hit && hit.shadowRoot && hit !== el) { const inner = hit.shadowRoot.elementFromPoint(x, y); if (!inner || inner === hit) break; hit = inner; }
  const contains = (a, b) => { for (let n = b; n; n = n.parentNode || n.host) if (n === a) return true; return false; };
  const label = hit && hit.closest && hit.closest('label');
  const own = hit && (contains(el, hit) || contains(hit, el) || (label && label.control === el));
  if (hit && !own) {
    const d = hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') + (typeof hit.className === 'string' && hit.className.trim() ? '.' + hit.className.trim().split(/\\s+/).slice(0, 2).join('.') : '');
    return { ok: false, code: 'covered', by: d };
  }
  return { ok: true, x, y };
}`;

/** callFunctionOn(element): get ready to type. Answers what kind of field this is. */
export const PREPARE_FILL = `function (clear) {
  const el = this;
  if (!el.isConnected) return { ok: false, code: 'detached' };
  const tag = el.tagName, type = (el.type || '').toLowerCase();
  if (tag === 'INPUT' && type === 'file') return { ok: false, code: 'not_editable', why: 'it takes files: use upload' };
  if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) return { ok: false, code: 'not_editable', why: 'use check or uncheck' };
  if (tag === 'SELECT') return { ok: false, code: 'not_editable', why: 'use select' };
  const field = tag === 'INPUT' || tag === 'TEXTAREA';
  if (!field && !el.isContentEditable) return { ok: false, code: 'not_editable', why: 'it is a <' + tag.toLowerCase() + '>' };
  if (el.disabled) return { ok: false, code: 'disabled' };
  if (el.readOnly) return { ok: false, code: 'read_only' };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  el.focus();
  if (clear) {
    if (field) { try { el.select(); } catch (_) {} }
    else { const s = getSelection(); s.selectAllChildren(el); }
  } else if (field) { try { el.setSelectionRange(el.value.length, el.value.length); } catch (_) {} }
  else { const s = getSelection(); s.selectAllChildren(el); s.collapseToEnd(); }
  const direct = field && /^(date|time|datetime-local|month|week|color|range)$/.test(type);
  return { ok: true, direct, field, secret: type === 'password', empty: field ? el.value === '' : el.textContent === '' };
}`;

/** callFunctionOn(element, value): set a value typing cannot (date pickers, sliders, clearing). */
export const SET_VALUE = `function (value) {
  const el = this;
  if (el.isContentEditable) { el.textContent = value; el.dispatchEvent(new InputEvent('input', { bubbles: true })); return { ok: true }; }
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: el.value === value, value: el.value };
}`;

export const READ_VALUE = `function () { return 'value' in this && typeof this.value === 'string' ? this.value : this.innerText ?? ''; }`;

/** callFunctionOn(select, wanted[]): choose options by value or label. */
export const SELECT_NATIVE = `function (wanted) {
  const el = this;
  if (el.tagName !== 'SELECT') return { custom: true };
  if (el.disabled) return { ok: false, code: 'disabled' };
  if (wanted.length > 1 && !el.multiple) return { ok: false, code: 'not_multiple' };
  const t = (o) => o.text.replace(/\\s+/g, ' ').trim();
  const picks = wanted.map((w) => { const l = w.trim().toLowerCase(); const o = [...el.options]; return o.find((x) => x.value === w) || o.find((x) => t(x).toLowerCase() === l) || o.find((x) => t(x).toLowerCase().startsWith(l)); });
  const miss = wanted.filter((_, i) => !picks[i]);
  if (miss.length) return { ok: false, code: 'option_not_found', miss, seen: [...el.options].slice(0, 30).map(t) };
  el.focus();
  for (const o of el.options) o.selected = picks.includes(o);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { ok: true, chosen: picks.map(t) };
}`;

/** Expression: a visible option of an open custom dropdown. */
export function optionExpr(want: string): string {
  return `(() => {
  const want = ${JSON.stringify(want.trim().toLowerCase())};
  const text = (o) => (o.textContent || '').replace(/\\s+/g, ' ').trim();
  const opts = [...document.querySelectorAll('[role=option],[role=menuitemradio],[role=menuitem]')].filter((o) => { const r = o.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
  const hit = opts.find((o) => text(o).toLowerCase() === want) || opts.find((o) => text(o).toLowerCase().startsWith(want)) || opts.find((o) => text(o).toLowerCase().includes(want));
  if (!hit) return { ok: false, seen: opts.slice(0, 20).map(text) };
  hit.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  const r = hit.getBoundingClientRect();
  return { ok: true, chosen: text(hit), x: r.left + r.width / 2, y: r.top + r.height / 2 };
})()`;
}

/** Expression: elements that act like buttons but do not say so (a div with a pointer cursor). */
export const CLICKABLES = `(() => {
  const SAY = 'a[href],button,input,select,textarea,summary,label,option,[role],[tabindex],[contenteditable]';
  const out = [];
  for (const el of document.querySelectorAll('body *')) {
    if (out.length >= 60) break;
    if (el.closest(SAY) || el.querySelector(SAY) || el instanceof SVGElement) continue;
    if (!el.onclick && getComputedStyle(el).cursor !== 'pointer') continue;
    const p = el.parentElement;
    if (!el.onclick && p && getComputedStyle(p).cursor === 'pointer') continue;
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden') out.push(el);
  }
  return out;
})()`;

export const FILE_INPUTS = `[...document.querySelectorAll('input[type=file]')]`;

/** callFunctionOn(element): a name for a file input or clickable the accessibility tree skips. */
export const DESCRIBE = `function () {
  const l = this.labels && this.labels[0];
  const t = (this.getAttribute('aria-label') || (l && l.textContent) || this.innerText || this.getAttribute('title') || this.getAttribute('name') || this.id || '').replace(/\\s+/g, ' ').trim();
  return t.slice(0, 100);
}`;

/** callFunctionOn(root element): readable markdown. */
export const MARKDOWN = `function () {
  const skip = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|SVG|IFRAME|CANVAS|BUTTON|INPUT|SELECT|TEXTAREA)$/i;
  const inline = (n) => {
    if (n.nodeType === 3) return n.nodeValue.replace(/\\s+/g, ' ');
    if (n.nodeType !== 1 || skip.test(n.tagName)) return '';
    if (n.hidden || n.getAttribute('aria-hidden') === 'true') return '';
    const t = n.tagName;
    if (t === 'BR') return '\\n';
    if (t === 'IMG') return n.alt ? '![' + n.alt + '](' + n.src + ')' : '';
    const s = [...n.childNodes].map(inline).join('');
    if (!s.trim()) return s;
    if (t === 'A' && n.href) return '[' + s.trim() + '](' + n.href + ')';
    if (t === 'STRONG' || t === 'B') return '**' + s.trim() + '**';
    if (t === 'EM' || t === 'I') return '*' + s.trim() + '*';
    if (t === 'CODE') return '\`' + s + '\`';
    return s;
  };
  const BLOCK = /^(P|DIV|SECTION|ARTICLE|MAIN|HEADER|FOOTER|NAV|ASIDE|UL|OL|LI|TABLE|PRE|BLOCKQUOTE|H[1-6]|DL|DT|DD|FIGURE|FIGCAPTION|FORM|DETAILS|SUMMARY|HR|BODY)$/;
  const block = (n, depth) => {
    const out = []; let run = '';
    const flush = () => { const s = run.replace(/[ \\t]+/g, ' ').trim(); if (s) out.push(s); run = ''; };
    for (const c of n.childNodes) {
      if (c.nodeType !== 1 || !BLOCK.test(c.tagName)) { run += inline(c); continue; }
      if (skip.test(c.tagName) || c.hidden || c.getAttribute('aria-hidden') === 'true' || getComputedStyle(c).display === 'none') continue;
      flush();
      const t = c.tagName;
      if (/^H[1-6]$/.test(t)) { const s = inline(c).trim(); if (s) out.push('#'.repeat(+t[1]) + ' ' + s); }
      else if (t === 'PRE') out.push('\`\`\`\\n' + c.innerText.replace(/\\n$/, '') + '\\n\`\`\`');
      else if (t === 'HR') out.push('---');
      else if (t === 'UL' || t === 'OL') out.push([...c.children].map((li, i) => '  '.repeat(depth) + (t === 'OL' ? i + 1 + '. ' : '- ') + block(li, depth + 1).trim().replace(/\\n\\n/g, '\\n')).join('\\n'));
      else if (t === 'TABLE') { const rows = [...c.rows].map((r) => '| ' + [...r.cells].map((x) => inline(x).replace(/\\s+/g, ' ').replace(/\\|/g, '\\\\|').trim()).join(' | ') + ' |'); if (rows[0]) rows.splice(1, 0, '|' + ' --- |'.repeat(c.rows[0].cells.length)); out.push(rows.join('\\n')); }
      else if (t === 'BLOCKQUOTE') out.push(block(c, depth).split('\\n').map((l) => '> ' + l).join('\\n'));
      else { const s = block(c, depth); if (s) out.push(s); }
    }
    flush();
    return out.join('\\n\\n');
  };
  return block(this, 0).replace(/\\n{3,}/g, '\\n\\n');
}`;

/** Collects Core Web Vitals from the moment a document starts. */
export const VITALS_HOOK = `(() => {
  if (window.__tronVitals) return;
  const v = (window.__tronVitals = { lcp: null, cls: 0, inp: null });
  const ob = (type, fn, extra) => { try { new PerformanceObserver((l) => l.getEntries().forEach(fn)).observe({ type, buffered: true, ...extra }); } catch (_) {} };
  ob('largest-contentful-paint', (e) => { v.lcp = e.startTime; v.lcpElement = e.element ? e.element.tagName.toLowerCase() + (e.element.id ? '#' + e.element.id : '') : undefined; });
  ob('layout-shift', (e) => { if (!e.hadRecentInput) v.cls += e.value; });
  ob('event', (e) => { if (e.interactionId) v.inp = Math.max(v.inp || 0, e.duration); }, { durationThreshold: 16 });
})()`;

export const VITALS_READ = `(() => {
  const n = performance.getEntriesByType('navigation')[0] || {};
  const p = performance.getEntriesByName('first-contentful-paint')[0];
  const v = window.__tronVitals || {};
  const r = (x) => (x == null ? null : Math.round(x * 1000) / 1000);
  return { url: location.href, ttfb: r(n.responseStart), fcp: p ? r(p.startTime) : null, lcp: r(v.lcp), lcpElement: v.lcpElement, cls: r(v.cls ?? 0), inp: r(v.inp), domContentLoaded: r(n.domContentLoadedEventEnd), load: r(n.loadEventEnd) };
})()`;

/** Our own accessibility checks: the failures that stop people, with the element named. */
export const A11Y = `(() => {
  const out = [];
  const where = (el) => { const c = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\\s+/)[0] : ''; return el.tagName.toLowerCase() + (el.id ? '#' + el.id : c); };
  const add = (rule, impact, el, help) => out.push({ rule, impact, element: el ? where(el) : 'document', help });
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && !el.closest('[aria-hidden=true],[inert]'); };
  const name = (el) => (el.getAttribute('aria-label') || (el.getAttribute('aria-labelledby') || '').split(/\\s+/).map((i) => document.getElementById(i)?.textContent || '').join(' ').trim() || [...(el.labels || [])].map((l) => l.textContent).join(' ').trim() || (el.innerText || '').trim() || [...el.querySelectorAll('img[alt],svg title')].map((x) => x.alt || x.textContent).join(' ').trim() || (/^(submit|button|reset)$/.test(el.type || '') ? el.value : '') || el.title || '').trim();
  if (!document.documentElement.lang) add('html-lang', 'serious', null, 'set <html lang>');
  if (!document.title.trim()) add('document-title', 'serious', null, 'set <title>');
  if (!document.querySelector('main,[role=main]')) add('landmark-main', 'moderate', null, 'add a <main>');
  const vp = document.querySelector('meta[name=viewport]');
  if (vp && /user-scalable\\s*=\\s*(no|0)|maximum-scale\\s*=\\s*1(\\D|$)/.test(vp.content)) add('viewport-zoom', 'serious', vp, 'let people zoom');
  for (const i of document.querySelectorAll('img:not([alt])')) if (vis(i) && !/^(none|presentation)$/.test(i.getAttribute('role') || '')) add('image-alt', 'critical', i, 'add alt text (alt="" if decorative)');
  for (const b of document.querySelectorAll('button,[role=button],input[type=submit],input[type=button]')) if (vis(b) && !name(b)) add('button-name', 'critical', b, 'give the button a name');
  for (const a of document.querySelectorAll('a[href]')) if (vis(a) && !name(a)) add('link-name', 'serious', a, 'give the link text');
  for (const f of document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]):not([type=image]),select,textarea')) if (vis(f) && !name(f)) add('label', 'critical', f, f.placeholder ? 'a placeholder is not a label' : 'label the field');
  for (const f of document.querySelectorAll('iframe')) if (vis(f) && !f.title && !f.getAttribute('aria-label')) add('frame-title', 'serious', f, 'title the iframe');
  for (const t of document.querySelectorAll('[tabindex]')) if (t.tabIndex > 0) add('tabindex', 'serious', t, 'positive tabindex breaks tab order');
  const ids = {}; for (const e of document.querySelectorAll('[id]')) { if (ids[e.id] === 1) add('duplicate-id', 'moderate', e, 'ids must be unique'); ids[e.id] = (ids[e.id] || 0) + 1; }
  let last = 0; for (const h of document.querySelectorAll('h1,h2,h3,h4,h5,h6')) { if (!vis(h)) continue; const l = +h.tagName[1]; if (last && l > last + 1) add('heading-order', 'moderate', h, 'h' + last + ' jumps to h' + l); last = l; }
  if (!document.querySelector('h1')) add('page-has-heading-one', 'moderate', null, 'add an h1');
  const rgb = (c) => { const m = /rgba?\\(([^)]+)\\)/.exec(c); if (!m) return null; const p = m[1].split(/[ ,/]+/).map(Number); return { c: p.slice(0, 3), a: p[3] ?? 1 }; };
  const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  let n = 0;
  for (const el of document.querySelectorAll('body *')) {
    if (n > 40) break;
    if (![...el.childNodes].some((x) => x.nodeType === 3 && x.nodeValue.trim()) || !vis(el)) continue;
    const st = getComputedStyle(el), fg = rgb(st.color); if (!fg || fg.a < 1) continue;
    let bg = null, skip = false;
    for (let p = el; p; p = p.parentElement) { const s = getComputedStyle(p); if (s.backgroundImage !== 'none' || +s.opacity < 1) { skip = true; break; } const b = rgb(s.backgroundColor); if (b && b.a === 1) { bg = b.c; break; } if (b && b.a > 0) { skip = true; break; } }
    if (skip) continue;
    const [x, y] = [lum(fg.c), lum(bg || [255, 255, 255])].sort((a, b) => b - a), ratio = (x + 0.05) / (y + 0.05);
    const px = parseFloat(st.fontSize), big = px >= 24 || (px >= 18.66 && +st.fontWeight >= 700);
    if (ratio < (big ? 3 : 4.5)) { n++; add('color-contrast', 'serious', el, 'contrast ' + ratio.toFixed(2) + ', needs ' + (big ? 3 : 4.5)); }
  }
  return out;
})()`;

/** React component tree, read from the fibers React hangs on its root. */
export const REACT_TREE = `(() => {
  const key = (o, p) => Object.keys(o).find((k) => k.startsWith(p));
  let root = null;
  for (const el of document.querySelectorAll('*')) { const k = key(el, '__reactContainer$'); if (k) { root = el[k]; break; } }
  if (!root) { for (const el of document.querySelectorAll('body, body *')) { const k = key(el, '__reactFiber$'); if (k) { root = el[k]; while (root.return) root = root.return; break; } } }
  if (!root) return null;
  if (root.stateNode && root.stateNode.current) root = root.stateNode.current;
  const nm = (t) => (!t || typeof t === 'string' ? null : t.displayName || t.name || (t.render && nm(t.render)) || (t.type && nm(t.type)) || null);
  const lines = []; let n = 0;
  (function walk(f, d) {
    for (; f && n < 1500; f = f.sibling) {
      const name = nm(f.type); let dd = d;
      if (name) { n++; const props = Object.keys(f.memoizedProps || {}).filter((k) => k !== 'children').slice(0, 6); lines.push('  '.repeat(d) + name + (f.key ? ' key=' + f.key : '') + (props.length ? ' (' + props.join(', ') + ')' : '')); dd = d + 1; }
      if (f.child) walk(f.child, dd);
    }
  })(root.child, 0);
  return lines.join('\\n');
})()`;

/** Collects tools a page registers through navigator.modelContext (WebMCP). */
export const WEBMCP_HOOK = `(() => {
  if (window.__tronTools) return;
  const tools = (window.__tronTools = new Map());
  const add = (t) => { if (t && t.name) tools.set(t.name, t); return { unregister: () => tools.delete(t.name) }; };
  const mc = { registerTool: add, unregisterTool: (n) => tools.delete(n), provideContext: (c) => { tools.clear(); (c && c.tools || []).forEach(add); }, clearContext: () => tools.clear() };
  try {
    const real = navigator.modelContext;
    if (real && real.registerTool) { const o = real.registerTool.bind(real); real.registerTool = (t, ...a) => { add(t); return o(t, ...a); }; }
    else Object.defineProperty(navigator, 'modelContext', { value: mc, configurable: true });
  } catch (_) {}
})()`;
