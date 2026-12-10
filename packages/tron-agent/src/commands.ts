/* eslint-disable @typescript-eslint/no-explicit-any */
/** Every command, defined once: the CLI parser, the help and the MCP tools all come from this table. */
import type { Engine, Handle } from './engine.js';
import { domainAllowed, globToRegex, sleep } from './engine.js';
import { AgentError } from './errors.js';
import { A11Y, MARKDOWN, REACT_TREE, VITALS_READ } from './inpage.js';
import { parseKey, parseModifiers } from './keys.js';

/** Files and cookies-on-disk: present in the CLI, absent in a web server. */
export interface Host {
  read(path: string): Promise<Buffer>;
  write(path: string, data: string | Uint8Array): Promise<string>;
  abs(path: string): string;
  dataDir: string;
  stdin?: string;
}
export interface Ctx { engine: Engine; host?: Host; memory: Memory; run: (argv: string[]) => Promise<Result> }
export interface Memory { pending: Map<string, string[]>; scratch: Map<string, any> }
export interface Result { text?: string; data?: any; image?: { data: string; mimeType: string }; page?: boolean }
export interface Args { pos: string[]; f: Record<string, any> }
export interface Command {
  name: string;
  alias?: string[];
  group: string;
  /** What an action policy calls it. */
  cat: string;
  args: string;
  /** "full", "depth/d:n", "name:s", "header:l": boolean, number, string, repeatable. */
  flags?: string;
  help: string;
  /** Needs the machine's files. */
  local?: boolean;
  run(c: Ctx, a: Args): Promise<Result>;
}

export const COMMANDS: Command[] = [];
export const def = (c: Command) => void COMMANDS.push(c);
const t = (text: string, data?: any): Result => ({ text, data: data ?? { message: text } });
const page = (text: string, data?: any): Result => ({ ...t(text, data), page: true });
const need = (v: string | undefined, what: string): string => {
  if (v === undefined || v === '') throw new AgentError('usage', `missing ${what}`);
  return v;
};
const num = (v: string | undefined, what: string): number => {
  const n = Number(v);
  if (v === undefined || !Number.isFinite(n)) throw new AgentError('usage', `${what} must be a number`);
  return n;
};
export const needHost = (c: Ctx): Host => {
  if (!c.host) throw new AgentError('denied', 'this needs local files, which a remote browser does not have');
  return c.host;
};
const kv = (o: Record<string, unknown>) => Object.entries(o).map(([k, v]) => (k === 'dialog' ? `dialog open: ${(v as any).type} ${JSON.stringify((v as any).message)} (answer with: dialog accept | dismiss)` : `${k}: ${String(v)}`)).join('\n');

/** Act, then say what the page did about it. */
async function act(c: Ctx, done: string, fn: () => Promise<Record<string, unknown> | void>): Promise<Result> {
  const b = await c.engine.before();
  const extra = (await fn()) ?? {};
  const after = { ...extra, ...(await c.engine.settle(b)) };
  return { text: [done, kv(after)].filter(Boolean).join('\n'), data: { done, ...after }, page: 'newTab' in after || 'dialog' in after || 'url' in after };
}

// ── navigation ────────────────────────────────────────────────────────────
def({ name: 'goto', alias: ['open', 'navigate'], group: 'Pages', cat: 'navigate', args: '[url]', flags: 'wait:s', help: 'Open a URL in the current tab (starts a browser if none is running). --wait load|domcontentloaded|networkidle|none', async run(c, a) {
  const r: any = a.pos[0] ? await c.engine.goto(a.pos[0], a.f.wait ?? 'load') : await c.engine.info();
  return page(`${r.title || '(untitled)'}\n${r.url}${r.warning ? `\nwarning: ${r.warning}` : ''}`, r);
} });
for (const [name, n] of [['back', -1], ['forward', 1]] as const) def({ name, group: 'Pages', cat: 'navigate', args: '', help: `Go ${name} in history`, async run(c) { const r = await c.engine.history(n); return page(`${r.title}\n${r.url}`, r); } });
def({ name: 'reload', group: 'Pages', cat: 'navigate', args: '', help: 'Reload the page', async run(c) { const r = await c.engine.reload(); return page(`${r.title}\n${r.url}`, r); } });
def({ name: 'pushstate', group: 'Pages', cat: 'navigate', args: '<url>', help: 'Navigate a single-page app without reloading', async run(c, a) {
  const u = JSON.stringify(need(a.pos[0], 'url'));
  return act(c, `pushed ${a.pos[0]}`, async () => { await c.engine.eval(`window.next?.router?.push ? void window.next.router.push(${u}) : (history.pushState(null, '', ${u}), dispatchEvent(new PopStateEvent('popstate')), undefined)`, { top: true }); });
} });
def({ name: 'read', group: 'Pages', cat: 'read', args: '[url]', flags: 'outline,grep:s', help: 'The page (or a URL opened first) as markdown. --outline: headings only', async run(c, a) {
  if (a.pos[0]) await c.engine.goto(a.pos[0]);
  const h = await c.engine.find('body');
  let md: string = await c.engine.call(h, MARKDOWN);
  if (a.f.outline) md = md.split('\n').filter((l) => /^#{1,6} /.test(l)).join('\n');
  if (a.f.grep) { const re = new RegExp(a.f.grep, 'i'); md = md.split('\n\n').filter((l) => re.test(l)).join('\n\n'); }
  return page(md, { ...(await c.engine.info()), markdown: md });
} });

// ── looking ───────────────────────────────────────────────────────────────
def({ name: 'snapshot', group: 'Looking', cat: 'snapshot', args: '', flags: 'interactive/i,compact/c,depth/d:n,selector/s:s,urls/u,all,include-hidden,grep/g:s,delta,full', help: 'The page as a tree with @refs to act on. -i only things to act on, -c drop structure, -d depth, -s scope, -g filter, --delta only what changed', async run(c, a) {
  const tab = await c.engine.tab();
  const s = await c.engine.snapshot({ interactive: a.f.interactive, compact: a.f.compact, depth: a.f.depth, selector: a.f.selector, urls: a.f.urls, all: a.f.all || a.f['include-hidden'], grep: a.f.grep });
  const prev = tab.lastSnapshot;
  tab.lastSnapshot = s.text;
  let body = s.text;
  if (a.f.delta && !a.f.full && prev !== undefined) {
    if (prev === s.text) body = '(unchanged since the last snapshot)';
    else { const d = diffLines(prev, s.text); if (d.length < body.length * 0.7) body = `(changes since the last snapshot)\n${d}`; }
  }
  return page(`Page: ${s.title || '(untitled)'}\nURL: ${s.url}${s.note ? `\nNote: ${s.note}` : ''}\n\n${body}`, { ...s, text: body });
} });
def({ name: 'screenshot', group: 'Looking', cat: 'read', args: '[path]', flags: 'full/f,full-page,annotate/a,selector/s:s,format:s,quality:n,if-changed', help: 'A picture of the page. --full, --annotate (numbers match @refs), -s one element, --if-changed', async run(c, a) {
  const ext = /\.(jpe?g|webp)$/i.exec(a.pos[0] ?? '')?.[1]?.toLowerCase();
  const format = a.f.format ?? (ext ? ext.replace('jpg', 'jpeg') : c.host ? 'png' : 'jpeg');
  const s = await c.engine.screenshot({ full: a.f.full || a.f['full-page'], annotate: a.f.annotate, selector: a.f.selector, format, quality: a.f.quality });
  const tab = await c.engine.tab();
  if (a.f['if-changed'] && c.memory.scratch.get(`shot:${tab.id}`) === s.data) return t('unchanged since the last screenshot', { changed: false });
  c.memory.scratch.set(`shot:${tab.id}`, s.data);
  const legend = s.legend ? `\n${s.legend.join('\n')}` : '';
  if (!c.host) return { text: `screenshot${legend}`, data: { legend: s.legend }, image: { data: s.data, mimeType: `image/${s.format}` } };
  const path = await c.host.write(a.pos[0] ?? `tron-${Date.now()}.${s.format}`, Buffer.from(s.data, 'base64'));
  return { ...page(`screenshot -> ${path}${legend}`, { path, legend: s.legend }), image: { data: s.data, mimeType: `image/${s.format}` } };
} });
def({ name: 'pdf', group: 'Looking', cat: 'read', local: true, args: '<path>', flags: 'landscape', help: 'Save the page as a PDF', async run(c, a) {
  const r = await c.engine.send('Page.printToPDF', { printBackground: true, landscape: !!a.f.landscape }, 60_000);
  const path = await needHost(c).write(need(a.pos[0], 'path'), Buffer.from(r.data, 'base64'));
  return t(`pdf -> ${path}`, { path });
} });
def({ name: 'get', group: 'Looking', cat: 'get', args: '<text|html|value|attr|title|url|count|box|styles> [target] [name]', help: 'Read one thing: get text @e3, get attr @e3 href, get count li, get url', async run(c, a) {
  const [what, target, name] = a.pos;
  if (what === 'title' || what === 'url') { const i = await c.engine.info(); return page(i[what], { [what]: i[what] }); }
  if (what === 'count') { const n = (await c.engine.queryAll(need(target, 'selector'))).length; return t(String(n), { count: n }); }
  const h = await c.engine.find(target ?? (what === 'text' || what === 'html' ? 'body' : need(target, 'element')));
  if (what === 'box') { const b = await c.engine.box(h); return t(JSON.stringify(b), b); }
  const fns: Record<string, string> = { text: 'function () { return this.innerText ?? this.textContent; }', html: 'function () { return this.innerHTML; }', value: 'function () { return this.value ?? null; }', attr: 'function (n) { return this.getAttribute(n); }', styles: `function () { const s = getComputedStyle(this); return Object.fromEntries(['display','position','color','backgroundColor','fontFamily','fontSize','fontWeight','lineHeight','margin','padding','border','borderRadius','width','height','opacity','zIndex'].map((k) => [k, s[k]])); }` };
  if (!what || !fns[what]) throw new AgentError('usage', 'get text|html|value|attr|title|url|count|box|styles');
  const v = await c.engine.call(h, fns[what], ...(what === 'attr' ? [need(name, 'attribute name')] : []));
  return page(v === null ? '' : typeof v === 'string' ? v : JSON.stringify(v, null, 2), { [what]: v });
} });
def({ name: 'is', group: 'Looking', cat: 'get', args: '<visible|enabled|checked|editable> <target>', help: 'Ask yes or no about an element', async run(c, a) {
  const fns: Record<string, string> = { visible: `function () { const r = this.getBoundingClientRect(), s = getComputedStyle(this); return r.width > 0 && r.height > 0 && s.visibility === 'visible'; }`, enabled: `function () { return !(this.disabled || this.closest('fieldset[disabled]') || this.getAttribute('aria-disabled') === 'true'); }`, checked: `function () { return this.checked ?? this.getAttribute('aria-checked') === 'true'; }`, editable: 'function () { return (/^(INPUT|TEXTAREA)$/.test(this.tagName) && !this.disabled && !this.readOnly) || this.isContentEditable; }' };
  const fn = fns[a.pos[0] ?? ''];
  if (!fn) throw new AgentError('usage', 'is visible|enabled|checked|editable <target>');
  let v = false;
  try { v = await c.engine.call(await c.engine.find(need(a.pos[1], 'element'), a.pos[0] === 'visible' ? 500 : undefined), fn); } catch (e) { if (a.pos[0] !== 'visible' || !(e instanceof AgentError) || !/not_found|stale_ref/.test(e.code)) throw e; }
  return t(String(v), { [a.pos[0]!]: v });
} });
def({ name: 'eval', group: 'Looking', cat: 'eval', args: '[script]', flags: 'stdin,file:s,base64/b', help: 'Run JavaScript in the page and print what it returns', async run(c, a) {
  let js = a.f.file ? (await needHost(c).read(a.f.file)).toString() : a.f.stdin || a.pos[0] === '-' ? c.host?.stdin : a.pos.join(' ');
  js = need(js, 'script');
  if (a.f.base64) js = Buffer.from(js, 'base64').toString();
  const v = await c.engine.eval(js);
  return page(typeof v === 'string' ? v : v === undefined ? 'undefined' : JSON.stringify(v, null, 2), { result: v ?? null });
} });

// ── acting ────────────────────────────────────────────────────────────────
async function click(c: Ctx, h: Handle, a: Args, count = 1): Promise<Result> {
  if (a.f['new-tab']) {
    const href = await c.engine.call(h, `function () { return this.closest('a[href]')?.href ?? null; }`);
    if (!href) throw new AgentError('usage', `${h.label} is not a link, so --new-tab has nothing to open`);
    const tab = await c.engine.newTab(href);
    return page(`opened ${href} in ${tab.id}`, { tab: tab.id, url: href });
  }
  return act(c, `clicked ${h.label}`, async () => {
    const p = await c.engine.point(h, a.f.force);
    await c.engine.clickAt(p.x, p.y, { count, button: a.f.button, modifiers: a.f.modifiers ? parseModifiers(a.f.modifiers) : 0 });
  });
}
async function setChecked(c: Ctx, h: Handle, want: boolean): Promise<Result> {
  const state = () => c.engine.call(h, `function () { const i = this.matches('input') ? this : this.control ?? this.querySelector('input[type=checkbox],input[type=radio]') ?? this; return 'checked' in i ? i.checked : i.hasAttribute('aria-checked') ? i.getAttribute('aria-checked') === 'true' : null; }`);
  const now = await state();
  if (now === null) throw new AgentError('not_checkable', `${h.label} is not a checkbox, radio or switch`);
  if (now === want) return t(`${h.label} was already ${want ? 'checked' : 'unchecked'}`, { checked: want });
  return act(c, `${want ? 'checked' : 'unchecked'} ${h.label}`, async () => {
    // Styled checkboxes hide the real input; its label is what people click.
    const p = await c.engine.point(h).catch(() => null);
    if (p) await c.engine.clickAt(p.x, p.y);
    if ((await state()) !== want) await c.engine.call(h, 'function () { (this.labels?.[0] ?? this).click(); }');
    if ((await state()) !== want) throw new AgentError('not_checkable', `${h.label} did not become ${want ? 'checked' : 'unchecked'}`);
  });
}
async function hover(c: Ctx, h: Handle): Promise<Result> {
  return act(c, `hovering ${h.label}`, async () => { const p = await c.engine.point(h, true); await c.engine.mouse('mouseMoved', p.x, p.y); });
}
const fill = (c: Ctx, h: Handle, v: string, clear: boolean) => act(c, `${clear ? 'filled' : 'typed into'} ${h.label}`, () => c.engine.fill(h, v, clear));
async function choose(c: Ctx, h: Handle, values: string[]): Promise<Result> {
  let got: string[] = [];
  const r = await act(c, '', async () => { got = await c.engine.select(h, values); });
  const text = `selected ${got.map((g) => JSON.stringify(g)).join(', ')} in ${h.label}`;
  return { ...r, text: [text, r.text].filter(Boolean).join('\n'), data: { ...r.data, done: text, chosen: got } };
}
const CLICK_FLAGS = 'button:s,modifiers:s,new-tab,force';
def({ name: 'click', group: 'Acting', cat: 'click', args: '<target>', flags: CLICK_FLAGS, help: 'Click an element: click @e3, click "text=Sign in"', run: async (c, a) => click(c, await c.engine.find(need(a.pos[0], 'target')), a) });
def({ name: 'dblclick', group: 'Acting', cat: 'click', args: '<target>', flags: CLICK_FLAGS, help: 'Double-click', run: async (c, a) => click(c, await c.engine.find(need(a.pos[0], 'target')), a, 2) });
def({ name: 'fill', group: 'Acting', cat: 'fill', args: '<target> <text>', help: 'Replace what is in a field', run: async (c, a) => fill(c, await c.engine.find(need(a.pos[0], 'target')), a.pos[1] ?? need(undefined, 'text (use "" to clear)'), true) });
def({ name: 'type', group: 'Acting', cat: 'fill', args: '<target> <text>', help: 'Type at the end of a field, one key at a time', run: async (c, a) => fill(c, await c.engine.find(need(a.pos[0], 'target')), need(a.pos[1], 'text'), false) });
def({ name: 'press', alias: ['key'], group: 'Acting', cat: 'interact', args: '<key>', help: 'Press a key or shortcut: press Enter, press Control+a', run: (c, a) => act(c, `pressed ${a.pos[0]}`, () => c.engine.key(parseKey(need(a.pos[0], 'key')))) });
def({ name: 'keydown', group: 'Acting', cat: 'interact', args: '<key>', help: 'Hold a key', run: (c, a) => act(c, `holding ${a.pos[0]}`, () => c.engine.key(parseKey(need(a.pos[0], 'key')), 'down')) });
def({ name: 'keyup', group: 'Acting', cat: 'interact', args: '<key>', help: 'Let a key go', run: (c, a) => act(c, `released ${a.pos[0]}`, () => c.engine.key(parseKey(need(a.pos[0], 'key')), 'up')) });
def({ name: 'keyboard', group: 'Acting', cat: 'fill', args: '<type|insert> <text>', help: 'Type into whatever has focus', run: (c, a) => act(c, 'typed', () => (a.pos[0] === 'insert' || a.pos[0] === 'inserttext' ? c.engine.input('Input.insertText', { text: need(a.pos[1], 'text') }) : c.engine.typeText(need(a.pos[1], 'text')))) });
def({ name: 'hover', group: 'Acting', cat: 'interact', args: '<target>', help: 'Move the mouse over an element', run: async (c, a) => hover(c, await c.engine.find(need(a.pos[0], 'target'))) });
def({ name: 'focus', group: 'Acting', cat: 'interact', args: '<target>', help: 'Focus an element', run: async (c, a) => { const h = await c.engine.find(need(a.pos[0], 'target')); return act(c, `focused ${h.label}`, () => c.engine.call(h, 'function () { this.focus(); }')); } });
def({ name: 'check', group: 'Acting', cat: 'click', args: '<target>', help: 'Tick a checkbox, radio or switch', run: async (c, a) => setChecked(c, await c.engine.find(need(a.pos[0], 'target')), true) });
def({ name: 'uncheck', group: 'Acting', cat: 'click', args: '<target>', help: 'Untick it', run: async (c, a) => setChecked(c, await c.engine.find(need(a.pos[0], 'target')), false) });
def({ name: 'select', group: 'Acting', cat: 'fill', args: '<target> <value...>', help: 'Pick options by value or label (native and custom dropdowns)', run: async (c, a) => choose(c, await c.engine.find(need(a.pos[0], 'target')), [need(a.pos[1], 'option'), ...a.pos.slice(2)]) });
def({ name: 'drag', group: 'Acting', cat: 'interact', args: '<from> <to>', help: 'Drag one element onto another', async run(c, a) {
  const [from, to] = [await c.engine.find(need(a.pos[0], 'from')), await c.engine.find(need(a.pos[1], 'to'))];
  return act(c, `dragged ${from.label} to ${to.label}`, async () => {
    const p = await c.engine.point(from, true);
    await c.engine.mouse('mouseMoved', p.x, p.y);
    await c.engine.mouse('mousePressed', p.x, p.y, { button: 'left', buttons: 1, clickCount: 1 });
    const b = await c.engine.box(to);
    const q = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    for (let i = 1; i <= 12; i++) await c.engine.mouse('mouseMoved', p.x + ((q.x - p.x) * i) / 12, p.y + ((q.y - p.y) * i) / 12, { button: 'left', buttons: 1 });
    await sleep(60);
    await c.engine.mouse('mouseReleased', q.x, q.y, { button: 'left', buttons: 0, clickCount: 1 });
  });
} });
def({ name: 'upload', group: 'Acting', cat: 'upload', local: true, args: '<target> <file...>', help: 'Attach files to a file input', async run(c, a) {
  if (c.engine.opts.remote) throw new AgentError('denied', 'that browser runs on another machine, which does not have your files');
  const h = await c.engine.find(need(a.pos[0], 'target'));
  const files = a.pos.slice(1).map((f) => needHost(c).abs(f));
  need(files[0], 'file');
  for (const f of files) await needHost(c).read(f).catch(() => { throw new AgentError('not_found', `no such file: ${f}`); });
  if (!(await c.engine.call(h, `function () { return this.type === 'file'; }`))) throw new AgentError('not_editable', `${h.label} is not a file input (snapshots list those as "file")`);
  return act(c, `attached ${files.length} file(s) to ${h.label}`, async () => { await c.engine.cdp.send('DOM.setFileInputFiles', { objectId: h.objectId, files }, h.session); });
} });
def({ name: 'scroll', group: 'Acting', cat: 'scroll', args: '<up|down|left|right|top|bottom> [px]', flags: 'selector/s:s', help: 'Scroll the page, or one element with -s', async run(c, a) {
  const dir = a.pos[0] ?? 'down';
  const n = a.pos[1] === undefined ? 600 : num(a.pos[1], 'px');
  const d = ({ up: [0, -n], down: [0, n], left: [-n, 0], right: [n, 0], top: [0, -1e9], bottom: [0, 1e9] } as Record<string, number[]>)[dir];
  if (!d) throw new AgentError('usage', 'scroll up|down|left|right|top|bottom [px]');
  const h = await c.engine.find(a.f.selector ?? 'body');
  const r = await c.engine.call(h, `function (dx, dy, own) { let e = own ? this : document.scrollingElement; const can = (x) => x.scrollHeight > x.clientHeight + 1 || x.scrollWidth > x.clientWidth + 1; if (!own && !can(e)) e = [...document.querySelectorAll('body *')].filter((x) => can(x) && /(auto|scroll)/.test(getComputedStyle(x).overflow)).sort((p, q) => q.clientHeight * q.clientWidth - p.clientHeight * p.clientWidth)[0] || e; const b = [e.scrollLeft, e.scrollTop]; e.scrollBy({ left: dx, top: dy, behavior: 'instant' }); return { scrolled: b[0] !== e.scrollLeft || b[1] !== e.scrollTop, x: Math.round(e.scrollLeft), y: Math.round(e.scrollTop), max: e.scrollHeight - e.clientHeight }; }`, d[0], d[1], !!a.f.selector);
  await sleep(150);
  return t(r.scrolled ? `scrolled to ${r.x},${r.y} of ${r.max}` : 'nothing moved (already at the edge)', r);
} });
def({ name: 'scrollintoview', group: 'Acting', cat: 'scroll', args: '<target>', help: 'Scroll until an element shows', run: async (c, a) => { const h = await c.engine.find(need(a.pos[0], 'target')); await c.engine.call(h, `function () { this.scrollIntoView({ block: 'center', behavior: 'instant' }); }`); return t(`showing ${h.label}`); } });
def({ name: 'tap', group: 'Acting', cat: 'click', args: '<target>', help: 'Touch an element (for mobile emulation)', run: async (c, a) => { const h = await c.engine.find(need(a.pos[0], 'target')); return act(c, `tapped ${h.label}`, async () => { const p = await c.engine.point(h); await c.engine.input('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [p] }); await c.engine.input('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); }); } });
def({ name: 'mouse', group: 'Acting', cat: 'interact', args: '<move|down|up|wheel|click> [a] [b]', flags: 'button:s', help: 'The raw mouse: mouse move 100 200, mouse click 100 200, mouse down, mouse wheel 300', run: (c, a) => act(c, `mouse ${a.pos[0]}`, async () => {
  const tab = await c.engine.tab();
  const { x, y } = tab.mouse;
  const button = a.f.button ?? 'left';
  switch (a.pos[0]) {
    case 'move': return c.engine.mouse('mouseMoved', num(a.pos[1], 'x'), num(a.pos[2], 'y'));
    case 'click': return c.engine.clickAt(num(a.pos[1], 'x'), num(a.pos[2], 'y'), { button });
    case 'down': return c.engine.mouse('mousePressed', x, y, { button: a.pos[1] ?? button, clickCount: 1 });
    case 'up': return c.engine.mouse('mouseReleased', x, y, { button: a.pos[1] ?? button, clickCount: 1 });
    case 'wheel': return c.engine.mouse('mouseWheel', x, y, { deltaY: Number(a.pos[1] ?? 100), deltaX: Number(a.pos[2] ?? 0) });
  }
  throw new AgentError('usage', 'mouse move|click|down|up|wheel');
}) });
def({ name: 'highlight', group: 'Acting', cat: 'get', args: '<target>', help: 'Outline an element for a person watching', run: async (c, a) => { const h = await c.engine.find(need(a.pos[0], 'target')); await c.engine.call(h, `function () { this.scrollIntoView({ block: 'center' }); const o = this.style.outline; this.style.outline = '3px solid #e11d48'; setTimeout(() => { this.style.outline = o; }, 4000); }`); return t(`highlighted ${h.label}`); } });
def({ name: 'clipboard', group: 'Acting', cat: 'interact', args: '<read|write|copy|paste> [text]', help: "The browser's clipboard", async run(c, a) {
  await c.engine.cdp.send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => {});
  if (a.pos[0] === 'read') { const v = await c.engine.eval('navigator.clipboard.readText()', { top: true }); return page(v, { text: v }); }
  if (a.pos[0] === 'write') { await c.engine.eval(`navigator.clipboard.writeText(${JSON.stringify(need(a.pos[1], 'text'))})`, { top: true }); return t('copied'); }
  if (a.pos[0] === 'copy' || a.pos[0] === 'paste') return act(c, a.pos[0], () => c.engine.key(parseKey(a.pos[0] === 'copy' ? 'mod+c' : 'mod+v')));
  throw new AgentError('usage', 'clipboard read|write|copy|paste');
} });
def({ name: 'find', group: 'Acting', cat: 'get', args: '<role|text|label|placeholder|alt|title|testid|first|last|nth> <value> [action] [text]', flags: `name:s,exact,${CLICK_FLAGS}`, help: 'Find the way a person would, then act: find role button click --name "Sign in", find label Email fill me@x.com. Actions: click fill type check uncheck hover select text (default text)', async run(c, a) {
  let [by, value, action = 'text', text] = a.pos as [string, string, string?, string?];
  let nth = 0;
  need(value, 'value');
  if (by === 'nth') { nth = num(value, 'n'); [value, action = 'text', text] = a.pos.slice(2) as [string, string?, string?]; by = 'css'; }
  else if (by === 'first' || by === 'last') { nth = by === 'last' ? -1 : 0; by = 'css'; }
  else if (!/^(role|text|label|placeholder|alt|title|testid)$/.test(by)) throw new AgentError('usage', `find by role, text, label, placeholder, alt, title, testid, first, last or nth, not ${by}`);
  const h = await c.engine.locate(by, value, { name: a.f.name, exact: !!a.f.exact, nth });
  switch (action) {
    case 'click': return click(c, h, a);
    case 'dblclick': return click(c, h, a, 2);
    case 'fill': return fill(c, h, need(text, 'text'), true);
    case 'type': return fill(c, h, need(text, 'text'), false);
    case 'check': return setChecked(c, h, true);
    case 'uncheck': return setChecked(c, h, false);
    case 'hover': return hover(c, h);
    case 'select': return choose(c, h, [need(text, 'option')]);
    case 'text': { const v = await c.engine.call(h, 'function () { return this.innerText || this.value || this.alt || ""; }'); return page(v, { text: v }); }
  }
  throw new AgentError('usage', `find cannot ${action}`);
} });
def({ name: 'wait', group: 'Acting', cat: 'wait', args: '[target|ms]', flags: 'state:s,text:s,url:s,load:s,fn:s,timeout:n', help: 'Wait for an element, a time, --text, --url <glob>, --load networkidle, or --fn <js>. --state visible|hidden|attached|detached', async run(c, a) {
  const e = c.engine;
  const ms = a.f.timeout;
  const [x] = a.pos;
  if (a.f.load) { await e.waitLoad(a.f.load, ms); return t(`page reached ${a.f.load}`); }
  if (a.f.url) { const re = globToRegex(a.f.url); await e.until(`the URL to match ${a.f.url}`, async () => re.test((await e.info()).url), ms); return page((await e.info()).url); }
  if (a.f.text) { await e.until(`the text ${JSON.stringify(a.f.text)}`, () => e.eval(`document.body.innerText.toLowerCase().includes(${JSON.stringify(String(a.f.text).toLowerCase())})`), ms); return t(`found ${JSON.stringify(a.f.text)}`); }
  if (a.f.fn) { await e.until('the condition', () => e.eval(a.f.fn), ms); return t('condition met'); }
  need(x, 'something to wait for');
  if (/^\d+$/.test(x!)) { await sleep(Math.min(Number(x), 300_000)); return t(`waited ${x}ms`); }
  const state = a.f.state ?? 'visible';
  if (!/^(visible|hidden|attached|detached)$/.test(state)) throw new AgentError('usage', '--state visible|hidden|attached|detached');
  await e.until(`${x} to be ${state}`, async () => {
    const isRef = /^@?e\d+$/.test(x!);
    const h = isRef ? await e.find(x!).catch(() => undefined) : (await e.queryAll(x!))[0];
    if (state === 'attached') return !!h;
    if (state === 'detached') return !h;
    const vis = !!h && (await e.call(h, `function () { const r = this.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(this).visibility === 'visible'; }`));
    return state === 'visible' ? vis : !vis;
  }, ms);
  return t(`${x} is ${state}`);
} });

// ── tabs, frames, dialogs ─────────────────────────────────────────────────
def({ name: 'tab', alias: ['tabs'], group: 'Tabs', cat: 'navigate', args: '[list|new|close|<tab>] [url|tab]', flags: 'label:s', help: 'List tabs, or: tab new [url] [--label docs], tab t2, tab close [t2]', async run(c, a) {
  const e = c.engine;
  const [sub, arg] = a.pos;
  if (sub === 'new') { const tab = await e.newTab(arg ? e.normalizeUrl(arg) : 'about:blank', a.f.label); await e.activate(tab); return page(`${tab.id} ${tab.url}`, { tab: tab.id, url: tab.url }); }
  if (sub === 'close') { const tab = arg ? e.findTab(arg) : await e.tab(); await e.closeTab(tab); return t(`closed ${tab.id}${e.active ? `, now on ${e.active.id}` : ''}`); }
  if (sub && sub !== 'list') { const tab = e.findTab(sub); await e.activate(tab); return page(`now on ${tab.id} ${(await e.info()).url}`); }
  await e.tab();
  const rows = e.tabs.map((x) => ({ id: x.id, label: x.label, url: x.url, title: x.title, active: x === e.active }));
  return page(rows.map((r) => `${r.active ? '*' : ' '} ${r.id}${r.label ? ` (${r.label})` : ''}  ${r.title || '(untitled)'}  ${r.url}`).join('\n'), { tabs: rows });
} });
def({ name: 'frame', group: 'Tabs', cat: 'get', args: '[main|<target>]', help: 'Aim commands at an iframe (by name, URL, ref or selector), or back at main. With nothing: list them', async run(c, a) {
  if (!a.pos[0]) { const f = await c.engine.frames(); return page(f.map((x) => `${x.parent ? '  ' : ''}${x.name || '-'}  ${x.url}`).join('\n'), { frames: f.map(({ name, url }) => ({ name, url })) }); }
  const f = await c.engine.setFrame(a.pos[0]);
  return t(f ? `in frame ${f.name || f.url}` : 'in the main frame');
} });
def({ name: 'dialog', group: 'Tabs', cat: 'interact', args: '<accept|dismiss|status> [text]', help: 'Answer a confirm or prompt (alerts close themselves)', async run(c, a) {
  const tab = await c.engine.tab();
  const d = tab.dialog;
  if (a.pos[0] === 'status' || !a.pos[0]) return page(d ? `${d.type}: ${d.message}` : 'no dialog', { dialog: d ?? null });
  if (a.pos[0] !== 'accept' && a.pos[0] !== 'dismiss') throw new AgentError('usage', 'dialog accept|dismiss|status');
  if (!d) throw new AgentError('not_found', 'no dialog is open');
  await c.engine.send('Page.handleJavaScriptDialog', { accept: a.pos[0] === 'accept', ...(a.pos[1] !== undefined ? { promptText: a.pos[1] } : {}) });
  tab.dialog = undefined;
  return t(`${a.pos[0]}ed the ${d.type}`);
} });

// ── environment ───────────────────────────────────────────────────────────
export const DEVICES: Record<string, { w: number; h: number; scale: number; mobile: boolean; ua?: string }> = {
  'iphone 15': { w: 393, h: 852, scale: 3, mobile: true, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1' },
  'iphone se': { w: 375, h: 667, scale: 2, mobile: true, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1' },
  'pixel 8': { w: 412, h: 915, scale: 2.625, mobile: true, ua: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36' },
  ipad: { w: 820, h: 1180, scale: 2, mobile: true, ua: 'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1' },
  laptop: { w: 1280, h: 800, scale: 1, mobile: false },
  desktop: { w: 1920, h: 1080, scale: 1, mobile: false },
};
def({ name: 'set', group: 'Environment', cat: 'state', args: '<viewport|device|geo|offline|network|cpu|headers|credentials|media|useragent|timezone|locale> [values...]', help: 'set viewport 390 844 | device "iPhone 15" | geo 48.85 2.35 | offline on | network slow3g | cpu 4 | headers \'{"x":"y"}\' | credentials user pass | media dark | useragent ... | timezone Europe/Paris | locale fr-FR', async run(c, a) {
  const e = c.engine;
  const [what, x, y, z] = a.pos;
  const metrics = (w: number, h: number, scale: number, mobile: boolean) => e.setup('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: scale, mobile });
  switch (what) {
    case 'viewport': await metrics(num(x, 'width'), num(y, 'height'), z ? num(z, 'scale') : 1, false); break;
    case 'device': {
      const d = DEVICES[need(x, 'device').toLowerCase()];
      if (!d) throw new AgentError('usage', `devices: ${Object.keys(DEVICES).join(', ')}`);
      await metrics(d.w, d.h, d.scale, d.mobile);
      await e.setup('Emulation.setTouchEmulationEnabled', { enabled: d.mobile });
      if (d.ua) await e.setup('Emulation.setUserAgentOverride', { userAgent: d.ua });
      break;
    }
    case 'geo': await e.cdp.send('Browser.grantPermissions', { permissions: ['geolocation'] }).catch(() => {}); await e.setup('Emulation.setGeolocationOverride', { latitude: num(x, 'latitude'), longitude: num(y, 'longitude'), accuracy: 10 }); break;
    case 'offline': await e.setup('Network.emulateNetworkConditions', { offline: x !== 'off' && x !== 'false', latency: 0, downloadThroughput: -1, uploadThroughput: -1 }); break;
    case 'network': {
      const p = ({ slow3g: [400, 50_000], '3g': [150, 200_000], '4g': [40, 1_250_000], off: [0, -1] } as Record<string, number[]>)[x ?? ''];
      if (!p) throw new AgentError('usage', 'set network slow3g|3g|4g|off');
      await e.setup('Network.emulateNetworkConditions', { offline: false, latency: p[0], downloadThroughput: p[1], uploadThroughput: p[1] });
      break;
    }
    case 'cpu': await e.setup('Emulation.setCPUThrottlingRate', { rate: num(x, 'rate') }); break;
    case 'headers': { let headers: any; try { headers = JSON.parse(need(x, 'JSON')); } catch { throw new AgentError('usage', 'headers must be JSON, like {"x-test":"1"}'); } await e.setup('Network.setExtraHTTPHeaders', { headers }); break; }
    case 'credentials': e.credentials = x ? { username: x, password: y ?? '' } : undefined; await e.refreshFetch(); break;
    case 'media': {
      const features = [];
      for (const m of a.pos.slice(1)) features.push(/^(dark|light)$/.test(m) ? { name: 'prefers-color-scheme', value: m } : m === 'reduced-motion' ? { name: 'prefers-reduced-motion', value: 'reduce' } : m === 'forced-colors' ? { name: 'forced-colors', value: 'active' } : { name: 'prefers-contrast', value: m });
      await e.setup('Emulation.setEmulatedMedia', { features });
      break;
    }
    case 'useragent': await e.setup('Emulation.setUserAgentOverride', { userAgent: need(x, 'user agent') }); break;
    case 'timezone': await e.setup('Emulation.setTimezoneOverride', { timezoneId: need(x, 'timezone') }); break;
    case 'locale': await e.setup('Emulation.setLocaleOverride', { locale: need(x, 'locale') }); break;
    default: throw new AgentError('usage', 'set viewport|device|geo|offline|network|cpu|headers|credentials|media|useragent|timezone|locale');
  }
  return t(`${what} set`);
} });
def({ name: 'cookies', group: 'Environment', cat: 'state', args: '[get|set|clear] [name] [value]', flags: 'domain:s,path:s,http-only,secure,same-site:s,expires:n,url:s', help: 'List, set or clear cookies', async run(c, a) {
  const [sub = 'get', name, value] = a.pos;
  if (sub === 'clear') { await c.engine.send('Network.clearBrowserCookies'); return t('cookies cleared'); }
  if (sub === 'set') {
    const r = await c.engine.send('Network.setCookie', { name: need(name, 'name'), value: value ?? '', ...(a.f.domain ? { domain: a.f.domain } : { url: a.f.url ?? (await c.engine.info()).url }), path: a.f.path ?? '/', httpOnly: !!a.f['http-only'], secure: !!a.f.secure, ...(a.f['same-site'] ? { sameSite: a.f['same-site'] } : {}), ...(a.f.expires ? { expires: a.f.expires } : {}) });
    if (!r.success) throw new AgentError('denied', 'the browser refused that cookie');
    return t(`cookie ${name} set`);
  }
  const { cookies } = await c.engine.send('Network.getCookies');
  const list = name ? cookies.filter((x: any) => x.name === name) : cookies;
  return page(list.map((x: any) => `${x.name}=${x.value}  (${x.domain}${x.httpOnly ? ', httpOnly' : ''})`).join('\n') || '(no cookies)', { cookies: list });
} });
def({ name: 'storage', group: 'Environment', cat: 'state', args: '<local|session> [get|set|clear] [key] [value]', help: 'localStorage and sessionStorage', async run(c, a) {
  const [which, ...rest] = a.pos;
  if (which !== 'local' && which !== 'session') throw new AgentError('usage', 'storage local|session [get|set|clear]');
  const s = `${which}Storage`;
  const sub = /^(get|set|clear)$/.test(rest[0] ?? '') ? rest.shift() : 'get';
  if (sub === 'set') { await c.engine.eval(`${s}.setItem(${JSON.stringify(need(rest[0], 'key'))}, ${JSON.stringify(rest[1] ?? '')})`); return t('set'); }
  if (sub === 'clear') { await c.engine.eval(rest[0] ? `${s}.removeItem(${JSON.stringify(rest[0])})` : `${s}.clear()`); return t('cleared'); }
  const v = await c.engine.eval(rest[0] ? `${s}.getItem(${JSON.stringify(rest[0])})` : `({ ...${s} })`);
  return page(typeof v === 'string' ? v : JSON.stringify(v, null, 2), { value: v });
} });

// ── network and debugging ─────────────────────────────────────────────────
def({ name: 'network', group: 'Network', cat: 'network', args: '<requests|request|route|unroute|har> [id|url|start|stop] [path]', flags: 'filter:s,type:s,method:s,status:s,clear,abort,body:s,code:n,content-type:s,resource-type:s', help: 'network requests [--filter api --type fetch --status 4xx] | request r12 | route <glob> --abort or --body <json> | unroute [glob] | har start | har stop <path>', async run(c, a) {
  const e = c.engine;
  const tab = await e.tab();
  const [sub = 'requests', x, path] = a.pos;
  if (sub === 'requests') {
    if (a.f.clear) { tab.net = []; return t('cleared'); }
    const st = a.f.status ? (n?: number) => { const s = String(a.f.status); const r = /^(\d+)-(\d+)$/.exec(s); return n !== undefined && (r ? n >= +r[1]! && n <= +r[2]! : /^\dxx$/i.test(s) ? Math.floor(n / 100) === +s[0]! : n === +s); } : () => true;
    const types = a.f.type?.split(',');
    const list = tab.net.filter((n) => (!a.f.filter || n.url.includes(a.f.filter)) && (!types || types.includes(n.type)) && (!a.f.method || n.method === a.f.method.toUpperCase()) && st(n.status));
    return page(list.slice(-200).map((n) => `${n.id}  ${n.failed ? `FAILED ${n.failed}` : n.status ?? '...'}  ${n.method}  ${n.type}  ${n.url.slice(0, 300)}`).join('\n') || '(no requests)', { requests: list.slice(-200).map(({ id, method, url, type, status, failed, size }) => ({ id, method, url, type, status, failed, size })) });
  }
  if (sub === 'request') {
    const n = tab.net.find((r) => r.id === x);
    if (!n) throw new AgentError('not_found', `no request ${x}`);
    const b = await e.cdp.send('Network.getResponseBody', { requestId: n.requestId }, n.session).catch(() => null);
    const body = b ? (b.base64Encoded ? `(${Math.round(b.body.length * 0.75)} bytes, binary)` : b.body) : undefined;
    return page([`${n.method} ${n.url}`, `status: ${n.status ?? n.failed ?? 'pending'}`, `request headers: ${JSON.stringify(n.reqHeaders, null, 2)}`, n.postData ? `request body: ${n.postData}` : '', `response headers: ${JSON.stringify(n.resHeaders ?? {}, null, 2)}`, body !== undefined ? `response body:\n${body}` : ''].filter(Boolean).join('\n'), { ...n, session: undefined, body });
  }
  if (sub === 'route') {
    need(x, 'URL pattern');
    if (!a.f.abort && a.f.body === undefined && !a.f.code) throw new AgentError('usage', 'network route <glob> --abort | --body <text> [--code 200]');
    e.routes.push({ pattern: x!, abort: !!a.f.abort, body: a.f.body, status: a.f.code, contentType: a.f['content-type'], types: a.f['resource-type']?.split(',') });
    await e.refreshFetch();
    return t(`${a.f.abort ? 'blocking' : 'answering'} ${x}`);
  }
  if (sub === 'unroute') { e.routes = x ? e.routes.filter((r) => r.pattern !== x) : []; await e.refreshFetch(); return t(x ? `stopped routing ${x}` : 'all routes removed'); }
  if (sub === 'har' && x === 'start') { e.har = { since: Date.now() / 1000 }; return t('recording network to HAR'); }
  if (sub === 'har' && x === 'stop') {
    if (!e.har) throw new AgentError('no_har_recording', 'no HAR recording (network har start)');
    const since = e.har.since;
    const pairs = (h: any) => Object.entries(h ?? {}).map(([name, value]) => ({ name, value: String(value) }));
    const entries = await Promise.all(tab.net.filter((n) => n.wall >= since).map(async (n) => {
      const b = /json|text|xml|javascript/.test(n.mime ?? '') && (n.size ?? 0) < 2e6 ? await e.cdp.send('Network.getResponseBody', { requestId: n.requestId }, n.session, 5000).catch(() => null) : null;
      const time = n.end ? Math.max(0, (n.end - n.start) * 1000) : 0;
      return { startedDateTime: new Date(n.wall * 1000).toISOString(), time, request: { method: n.method, url: n.url, httpVersion: 'HTTP/1.1', headers: pairs(n.reqHeaders), queryString: [], cookies: [], headersSize: -1, bodySize: n.postData?.length ?? 0, ...(n.postData ? { postData: { mimeType: 'application/octet-stream', text: n.postData } } : {}) }, response: { status: n.status ?? 0, statusText: n.statusText ?? '', httpVersion: 'HTTP/1.1', headers: pairs(n.resHeaders), cookies: [], content: { size: n.size ?? 0, mimeType: n.mime ?? '', ...(b ? { text: b.body, ...(b.base64Encoded ? { encoding: 'base64' } : {}) } : {}) }, redirectURL: '', headersSize: -1, bodySize: n.size ?? -1 }, cache: {}, timings: { send: 0, wait: time, receive: 0 } };
    }));
    const p = await needHost(c).write(path ?? `tron-${Date.now()}.har`, JSON.stringify({ log: { version: '1.2', creator: { name: 'tron-agent', version: '1' }, entries } }, null, 1));
    e.har = undefined;
    return t(`${entries.length} requests -> ${p}`, { path: p, entries: entries.length });
  }
  throw new AgentError('usage', 'network requests|request|route|unroute|har start|har stop');
} });
def({ name: 'console', group: 'Network', cat: 'read', args: '', flags: 'clear,level:s', help: 'What the page logged. --level error,warning', async run(c, a) {
  const tab = await c.engine.tab();
  const lv = a.f.level?.split(',');
  const list = tab.console.filter((m) => !lv || lv.includes(m.type));
  if (a.f.clear) tab.console = [];
  return page(list.map((m) => `[${m.type}] ${m.text}`).join('\n') || '(nothing logged)', { messages: list });
} });
def({ name: 'errors', group: 'Network', cat: 'read', args: '', flags: 'clear', help: 'Uncaught errors on the page', async run(c, a) {
  const tab = await c.engine.tab();
  const list = tab.errors;
  if (a.f.clear) tab.errors = [];
  return page(list.map((m) => `${m.text}${m.url ? `\n    at ${m.url}` : ''}`).join('\n') || '(no errors)', { errors: list });
} });
def({ name: 'vitals', group: 'Network', cat: 'read', args: '[url]', help: 'Web vitals: LCP, CLS, INP, FCP, TTFB', async run(c, a) {
  if (a.pos[0]) { await c.engine.goto(a.pos[0]); await sleep(1000); }
  const v = await c.engine.eval(VITALS_READ, { top: true });
  return page(Object.entries(v).filter(([, x]) => x != null).map(([k, x]) => `${k}: ${x}`).join('\n'), v);
} });
def({ name: 'a11y', group: 'Network', cat: 'read', args: '[url]', help: 'Accessibility problems on the page, with the element that has each', async run(c, a) {
  if (a.pos[0]) await c.engine.goto(a.pos[0]);
  const v: any[] = await c.engine.eval(A11Y);
  const order = ['critical', 'serious', 'moderate'];
  v.sort((p, q) => order.indexOf(p.impact) - order.indexOf(q.impact));
  return page(v.map((x) => `${x.impact}  ${x.rule}  ${x.element}  ${x.help}`).join('\n') || 'no problems found by these checks', { issues: v });
} });
def({ name: 'react', group: 'Network', cat: 'read', args: '[tree]', help: "The page's React component tree", async run(c) {
  const v = await c.engine.eval(REACT_TREE, { top: true });
  if (v === null) throw new AgentError('not_found', 'no React on this page');
  return page(v, { tree: v });
} });
def({ name: 'webmcp', group: 'Network', cat: 'eval', args: '[list|call] [tool] [json]', help: 'Tools the page itself offers agents (WebMCP)', async run(c, a) {
  if (a.pos[0] === 'call') {
    let args: any;
    try { args = JSON.parse(a.pos[2] ?? '{}'); } catch { throw new AgentError('usage', 'arguments must be JSON'); }
    const v = await c.engine.eval(`(async () => { const t = window.__tronTools?.get(${JSON.stringify(need(a.pos[1], 'tool'))}); if (!t) throw new Error('the page offers no such tool'); return await t.execute(${JSON.stringify(args)}, {}); })()`, { top: true });
    return page(JSON.stringify(v, null, 2), { result: v });
  }
  const v: any[] = await c.engine.eval(`[...(window.__tronTools?.values() ?? [])].map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))`, { top: true });
  return page(v.map((x) => `${x.name}: ${x.description ?? ''}`).join('\n') || '(this page offers no tools)', { tools: v });
} });
def({ name: 'initscript', group: 'Network', cat: 'eval', args: '<add|remove> <script|id>', flags: 'file:s', help: 'JavaScript to run before every page loads', async run(c, a) {
  if (a.pos[0] === 'remove') { await c.engine.removeInitScript(need(a.pos[1], 'id')); return t('removed'); }
  if (a.pos[0] !== 'add') throw new AgentError('usage', 'initscript add <js> | add --file x.js | remove <id>');
  const id = await c.engine.addInitScript(a.f.file ? (await needHost(c).read(a.f.file)).toString() : need(a.pos[1], 'script'));
  return t(`added ${id}; it runs from the next page load`, { id });
} });
def({ name: 'locator', group: 'Network', cat: 'get', args: '<target>', help: 'A selector that survives for use in a test', async run(c, a) {
  const h = await c.engine.find(need(a.pos[0], 'target'));
  const v = await c.engine.call(h, `function () { const q = (s) => document.querySelectorAll(s).length === 1; const a = (n) => this.getAttribute(n); for (const n of ['data-testid', 'data-test', 'id', 'name', 'aria-label', 'placeholder']) { const x = a(n); if (x) { const s = n === 'id' && /^[a-z][\\w-]*$/i.test(x) ? '#' + x : this.tagName.toLowerCase() + '[' + n + '=' + JSON.stringify(x) + ']'; if (q(s)) return s; } } const p = []; for (let e = this; e && e !== document.body; e = e.parentElement) { if (e.id && q('#' + CSS.escape(e.id))) { p.unshift('#' + CSS.escape(e.id)); break; } const k = [...(e.parentElement?.children ?? [])].filter((x) => x.tagName === e.tagName); p.unshift(e.tagName.toLowerCase() + (k.length > 1 ? ':nth-of-type(' + (k.indexOf(e) + 1) + ')' : '')); } return p.join(' > '); }`);
  return t(v, { selector: v });
} });
def({ name: 'diff', group: 'Network', cat: 'read', args: '<snapshot|url> [url1] [url2]', flags: 'interactive/i', help: 'What changed since the last snapshot, or between two pages', async run(c, a) {
  if (a.pos[0] === 'url') {
    const grab = async (u: string) => { await c.engine.goto(u); return (await c.engine.snapshot({ interactive: a.f.interactive })).text.replace(/@e\d+ /g, ''); };
    const [p, q] = [await grab(need(a.pos[1], 'first URL')), await grab(need(a.pos[2], 'second URL'))];
    const d = diffLines(p, q);
    return page(d || 'no difference', { changed: !!d, diff: d });
  }
  if (a.pos[0] !== 'snapshot') throw new AgentError('usage', 'diff snapshot | diff url <a> <b>');
  const tab = await c.engine.tab();
  const prev = tab.lastSnapshot;
  if (prev === undefined) throw new AgentError('no_baseline', 'take a snapshot first');
  const s = await c.engine.snapshot({ interactive: a.f.interactive });
  tab.lastSnapshot = s.text;
  const d = diffLines(prev, s.text);
  return page(d || 'no difference', { changed: !!d, diff: d });
} });

/** Changed lines only, `-` then `+` (longest common subsequence). */
export function diffLines(a: string, b: string): string {
  const x = a.split('\n');
  const y = b.split('\n');
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let e = 0;
  while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
  const p = x.slice(s, x.length - e);
  const q = y.slice(s, y.length - e);
  if (p.length * q.length > 4e6) return [...p.map((l) => `- ${l}`), ...q.map((l) => `+ ${l}`)].join('\n');
  const L = Array.from({ length: p.length + 1 }, () => new Uint32Array(q.length + 1));
  for (let i = p.length - 1; i >= 0; i--) for (let j = q.length - 1; j >= 0; j--) L[i]![j] = p[i] === q[j] ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < p.length || j < q.length) {
    if (i < p.length && j < q.length && p[i] === q[j]) { i++; j++; } else if (j >= q.length || (i < p.length && L[i + 1]![j]! >= L[i]![j + 1]!)) out.push(`- ${p[i++]}`);
    else out.push(`+ ${q[j++]}`);
  }
  return out.join('\n');
}

// ── parsing and running ───────────────────────────────────────────────────
type FlagSpec = { name: string; type: 'b' | 's' | 'n' | 'l' };
export function flagSpecs(flags = ''): Map<string, FlagSpec> {
  const m = new Map<string, FlagSpec>();
  for (const f of flags.split(',').filter(Boolean)) {
    const [names, type = 'b'] = f.split(':') as [string, FlagSpec['type']?];
    const [name, short] = names.split('/') as [string, string?];
    const spec = { name, type };
    m.set(`--${name}`, spec);
    if (short) m.set(`-${short}`, spec);
  }
  return m;
}
export const GLOBAL_FLAGS = 'json,session:s,cdp:s,profile:s,headed,headless,timeout-ms:n,allowed-domains:s,policy:s,confirm-actions:s,max-output:n,content-boundaries,observe';

export function findCommand(name: string): Command | undefined {
  return COMMANDS.find((c) => c.name === name || c.alias?.includes(name));
}

export function parse(argv: string[], flags: string): Args {
  const specs = flagSpecs(flags);
  const out: Args = { pos: [], f: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') { out.pos.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith('-') || a === '-' || /^-\d/.test(a)) { out.pos.push(a); continue; }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const spec = specs.get(eq > 0 ? a.slice(0, eq) : a);
    if (!spec) throw new AgentError('usage', `unknown option ${a} (put -- before text that starts with a dash)`);
    let v: string | undefined = eq > 0 ? a.slice(eq + 1) : undefined;
    if (spec.type === 'b') {
      if (v === undefined && (argv[i + 1] === 'true' || argv[i + 1] === 'false')) v = argv[++i];
      out.f[spec.name] = v !== 'false';
      continue;
    }
    if (v === undefined) v = argv[++i];
    if (v === undefined) throw new AgentError('usage', `${a} needs a value`);
    if (spec.type === 'n') out.f[spec.name] = num(v, a);
    else if (spec.type === 'l') (out.f[spec.name] ??= []).push(v);
    else out.f[spec.name] = v;
  }
  return out;
}

export interface Policy { default?: 'allow' | 'deny'; allow?: string[]; deny?: string[]; confirm?: string[] }
const FIND_CAT: Record<string, string> = { click: 'click', dblclick: 'click', fill: 'fill', type: 'fill', check: 'click', uncheck: 'click', hover: 'interact', select: 'fill' };

/** Everything the policy must agree to before this command runs. */
export function categories(cmd: Command, a: Args): string[] {
  const out = [cmd.cat];
  if (cmd.name === 'find') {
    const action = a.pos[0] === 'nth' ? a.pos[3] : a.pos[2];
    if (action && FIND_CAT[action]) out.push(FIND_CAT[action]);
  }
  if (cmd.name === 'wait' && a.f.fn) out.push('eval');
  if (/^(read|vitals|a11y)$/.test(cmd.name) && a.pos[0]) out.push('navigate');
  if (cmd.name === 'diff' && a.pos[0] === 'url') out.push('navigate');
  if (a.f['new-tab']) out.push('navigate');
  return out;
}

/** Run one command line against a browser. Throws AgentError. */
export async function runCommand(c: Ctx, argv: string[], policy?: Policy, confirmed = false): Promise<Result> {
  const cmd = findCommand(argv[0] ?? '');
  if (!cmd) throw new AgentError('usage', `unknown command ${argv[0] ?? ''}`);
  const a = parse(argv.slice(1), [cmd.flags, GLOBAL_FLAGS].filter(Boolean).join(','));
  if (cmd.local && !c.host) throw new AgentError('denied', `${cmd.name} needs local files, which a remote browser does not have`);
  if (policy) {
    for (const cat of categories(cmd, a)) {
      const ok = policy.deny?.includes(cat) ? false : policy.allow?.includes(cat) || policy.confirm?.includes(cat) || policy.default !== 'deny';
      if (!ok) throw new AgentError('denied', `the action policy does not allow ${cat}`);
      if (!confirmed && policy.confirm?.includes(cat)) {
        const id = `c${Math.random().toString(36).slice(2, 8)}`;
        c.memory.pending.set(id, argv);
        setTimeout(() => c.memory.pending.delete(id), 60_000).unref?.();
        throw new AgentError('confirmation_required', `${cat} needs a person's yes: confirm ${id} (or deny ${id}); it expires in 60s`, { id, command: argv });
      }
    }
  }
  if (c.engine.opts.allowedDomains && cmd.cat !== 'navigate') {
    const { url } = await c.engine.tab();
    if (url && !domainAllowed(url, c.engine.opts.allowedDomains)) throw new AgentError('denied', `this page (${url}) is not in the allowed domains`);
  }
  return cmd.run(c, a);
}

export function help(name?: string): string {
  if (name) {
    const c = findCommand(name);
    if (!c) throw new AgentError('usage', `unknown command ${name}`);
    const flags = [...new Set([...flagSpecs(c.flags).values()].map((s) => `--${s.name}${s.type === 'b' ? '' : ` <${s.type === 'n' ? 'number' : 'value'}>`}`))];
    return `${c.name} ${c.args}${c.alias ? `   (also: ${c.alias.join(', ')})` : ''}\n  ${c.help}${flags.length ? `\n  ${flags.join('  ')}` : ''}`;
  }
  const groups = [...new Set(COMMANDS.map((c) => c.group))];
  return groups.map((g) => `${g}\n${COMMANDS.filter((c) => c.group === g).map((c) => `  ${`${c.name} ${c.args}`.trim()}\n      ${c.help}`).join('\n')}`).join('\n\n');
}

/** JSON Schema for one command's arguments, for MCP. */
export function inputSchema(c: Command): { type: 'object'; properties: Record<string, any>; required?: string[] } {
  const properties: Record<string, any> = {};
  const required: string[] = [];
  positional(c).forEach((p) => {
    properties[p.key] = p.rest ? { type: 'array', items: { type: 'string' }, description: p.label } : { type: 'string', description: p.label };
    if (p.required) required.push(p.key);
  });
  for (const s of flagSpecs(c.flags).values()) properties[s.name.replace(/-/g, '_')] = { type: s.type === 'b' ? 'boolean' : s.type === 'n' ? 'number' : 'string' };
  return { type: 'object', properties, ...(required.length ? { required } : {}) };
}
function positional(c: Command): { key: string; label: string; required: boolean; rest: boolean }[] {
  const out: { key: string; label: string; required: boolean; rest: boolean }[] = [];
  for (const m of c.args.matchAll(/(<(?:[^<>]|<[^<>]*>)+>|\[[^\]]+\])/g)) {
    const label = m[1]!.slice(1, -1);
    const rest = label.endsWith('...');
    const word = /^[a-z]+$/.test(label.replace('...', '')) ? label.replace('...', '') : out.length === 0 && label.includes('|') ? 'action' : `arg${out.length + 1}`;
    out.push({ key: out.some((o) => o.key === word) || flagSpecs(c.flags).has(`--${word}`) ? `arg${out.length + 1}` : word, label, required: m[1]!.startsWith('<'), rest });
  }
  return out;
}
/** An MCP call's arguments as a command line. Values can never turn into options: they follow `--`. */
export function toArgv(c: Command, args: Record<string, any>): string[] {
  const argv = [c.name];
  for (const s of new Set(flagSpecs(c.flags).values())) {
    const v = args[s.name.replace(/-/g, '_')];
    if (v === undefined || v === null) continue;
    if (s.type === 'b') argv.push(`--${s.name}=${v ? 'true' : 'false'}`);
    else argv.push(`--${s.name}=${String(v)}`);
  }
  argv.push('--');
  for (const p of positional(c)) {
    const v = args[p.key];
    if (v === undefined || v === null) break;
    argv.push(...(Array.isArray(v) ? v.map(String) : [String(v)]));
  }
  return argv;
}
