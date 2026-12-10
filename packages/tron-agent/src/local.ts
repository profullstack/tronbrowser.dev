/* eslint-disable @typescript-eslint/no-explicit-any */
/** Commands that touch this machine: saved logins, downloads, recordings, traces. */
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { def, needHost, type Ctx, type Host, type Result } from './commands.js';
import { sleep } from './engine.js';
import { AgentError } from './errors.js';

const t = (text: string, data?: any): Result => ({ text, data: data ?? { message: text } });

export function nodeHost(cwd: string, dataDir: string, stdin?: string): Host {
  const abs = (p: string) => (isAbsolute(p) ? p : resolve(cwd, p));
  return {
    dataDir, abs,
    ...(stdin !== undefined ? { stdin } : {}),
    read: (p) => readFile(abs(p)),
    async write(p, data) {
      const f = abs(p);
      await mkdir(dirname(f), { recursive: true });
      await writeFile(f, data);
      return f;
    },
  };
}

// ── encrypted files ───────────────────────────────────────────────────────
async function vaultKey(dir: string): Promise<Buffer> {
  const env = process.env.TRON_AGENT_KEY;
  if (env) {
    if (!/^[0-9a-f]{64}$/i.test(env)) throw new AgentError('usage', 'TRON_AGENT_KEY must be 64 hex characters');
    return Buffer.from(env, 'hex');
  }
  const f = join(dir, '.key');
  try {
    return Buffer.from((await readFile(f, 'utf8')).trim(), 'hex');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const k = randomBytes(32);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // 'wx': two first uses at once must not each write a key.
  await writeFile(f, k.toString('hex'), { mode: 0o600, flag: 'wx' }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'EEXIST') throw e;
  });
  return Buffer.from((await readFile(f, 'utf8')).trim(), 'hex');
}
export async function seal(dir: string, data: unknown): Promise<string> {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', await vaultKey(dir), iv);
  const body = Buffer.concat([c.update(JSON.stringify(data)), c.final()]);
  return JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: body.toString('base64') });
}
export async function unseal(dir: string, text: string): Promise<any> {
  const o = JSON.parse(text);
  if (o.v !== 1 || !o.iv) return o;
  try {
    const d = createDecipheriv('aes-256-gcm', await vaultKey(dir), Buffer.from(o.iv, 'base64'));
    d.setAuthTag(Buffer.from(o.tag, 'base64'));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(o.data, 'base64')), d.final()]).toString());
  } catch {
    throw new AgentError('denied', 'that file was sealed with a different key');
  }
}
const NAME = /^[\w.-]{1,64}$/;
const safeName = (n: string | undefined): string => {
  if (!n || !NAME.test(n) || n.startsWith('.')) throw new AgentError('usage', 'names use letters, digits, - and _');
  return n;
};

def({ name: 'state', group: 'Logins', cat: 'state', local: true, args: '<save|load|list|show|clear> [name|path]', help: 'Keep a login: state save work, later state load work. Saved encrypted; a path ending in .json is plain', async run(c, a) {
  const h = needHost(c);
  const dir = join(h.dataDir, 'states');
  const [sub, name] = a.pos;
  const plain = !!name && /\.json$/.test(name);
  const path = () => (plain ? h.abs(name!) : join(dir, `${safeName(name)}.sealed`));
  const load = async () => unseal(h.dataDir, await readFile(path(), 'utf8').catch(() => { throw new AgentError('not_found', `no saved state ${name}`); }));
  switch (sub) {
    case 'save': {
      const { cookies } = await c.engine.cdp.send('Storage.getCookies');
      const origin = await c.engine.evaluate(`({ origin: location.origin, localStorage: (() => { try { return { ...localStorage }; } catch { return {}; } })(), sessionStorage: (() => { try { return { ...sessionStorage }; } catch { return {}; } })() })`, { top: true });
      const data = { cookies, origins: [origin] };
      await mkdir(plain ? dirname(path()) : dir, { recursive: true, mode: 0o700 });
      await writeFile(path(), plain ? JSON.stringify(data, null, 2) : await seal(h.dataDir, data), { mode: 0o600 });
      await chmod(path(), 0o600);
      return t(`saved ${cookies.length} cookies -> ${path()}`, { path: path(), cookies: cookies.length });
    }
    case 'load': {
      const s = await load();
      await c.engine.cdp.send('Storage.setCookies', { cookies: (s.cookies ?? []).map(({ size: _s, session: _t, sameParty: _p, ...x }: any) => x) });
      for (const o of s.origins ?? []) {
        // Put storage back before the origin's own scripts run.
        const id = await c.engine.addInitScript(`if (location.origin === ${JSON.stringify(o.origin)} && !sessionStorage.__tronState) { sessionStorage.__tronState = '1'; for (const [k, v] of Object.entries(${JSON.stringify(o.localStorage ?? {})})) localStorage.setItem(k, v); for (const [k, v] of Object.entries(${JSON.stringify(o.sessionStorage ?? {})})) sessionStorage.setItem(k, v); }`);
        void id;
      }
      return t(`loaded ${s.cookies?.length ?? 0} cookies; open the site now`, { cookies: s.cookies?.length ?? 0 });
    }
    case 'list': { const l = (await readdir(dir).catch(() => [])).filter((f) => f.endsWith('.sealed')).map((f) => f.slice(0, -7)); return t(l.join('\n') || '(none saved)', { states: l }); }
    case 'show': { const s = await load(); const d = { cookies: s.cookies?.length ?? 0, domains: [...new Set((s.cookies ?? []).map((x: any) => x.domain))], origins: (s.origins ?? []).map((o: any) => o.origin) }; return t(JSON.stringify(d, null, 2), d); }
    case 'clear': await rm(path(), { force: true }); return t(`removed ${name}`);
  }
  throw new AgentError('usage', 'state save|load|list|show|clear');
} });

def({ name: 'auth', group: 'Logins', cat: 'state', local: true, args: '<save|login|list|show|delete> [name]', flags: 'url:s,username:s,password:s,password-stdin,username-selector:s,password-selector:s,submit-selector:s,no-navigate', help: 'A password vault the agent can use but not read: auth save gh --url ... --username ... --password-stdin, then auth login gh', async run(c, a) {
  const h = needHost(c);
  const dir = join(h.dataDir, 'auth');
  const [sub, name] = a.pos;
  const path = () => join(dir, `${safeName(name)}.sealed`);
  const load = async () => unseal(h.dataDir, await readFile(path(), 'utf8').catch(() => { throw new AgentError('not_found', `no saved login ${name}`); }));
  switch (sub) {
    case 'save': {
      const password = a.f['password-stdin'] ? h.stdin?.replace(/\r?\n$/, '') : a.f.password;
      if (!a.f.url || !a.f.username || !password) throw new AgentError('usage', 'auth save <name> --url <u> --username <u> --password-stdin');
      const url = c.engine.normalizeUrl(a.f.url);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(path(), await seal(h.dataDir, { url, username: a.f.username, password, userSel: a.f['username-selector'], passSel: a.f['password-selector'], submitSel: a.f['submit-selector'] }), { mode: 0o600 });
      return t(`saved ${name}`);
    }
    case 'login': {
      const s = await load();
      if (!a.f['no-navigate']) await c.engine.goto(s.url);
      const at = (await c.engine.info()).url;
      if (new URL(at).origin !== new URL(s.url).origin) throw new AgentError('denied', `the browser is at ${new URL(at).origin}, but this login is for ${new URL(s.url).origin}; nothing was typed`);
      const pass = a.f['password-selector'] ?? s.passSel ?? 'input[type=password]';
      const user = a.f['username-selector'] ?? s.userSel ?? 'input[type=email],input[autocomplete=username],input[name*=user i],input[name*=email i],input[name*=login i],input[id*=user i],input[type=text]';
      const visible = async (sel: string) => {
        for (const e of await c.engine.queryAll(sel)) if (await c.engine.call(e, `function () { const r = this.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !this.disabled && !this.readOnly; }`)) return { ...e, label: 'the login form', frameId: undefined, child: undefined };
        return undefined;
      };
      const submit = async () => {
        const sel = a.f['submit-selector'] ?? s.submitSel;
        const b = sel ? await visible(sel) : undefined;
        if (b) { const p = await c.engine.point(b); await c.engine.clickAt(p.x, p.y); } else { const { parseKey } = await import('./keys.js'); await c.engine.key(parseKey('Enter')); }
      };
      const u = await c.engine.until('a sign-in form', async () => (await visible(user)) ?? (await visible(pass)), 10_000);
      const before = await c.engine.before();
      let p = await visible(pass);
      const isPass = await c.engine.call(u, `function () { return this.type === 'password'; }`);
      if (!isPass) {
        const w = await c.engine.fill(u, s.username);
        if (w.warning) throw new AgentError('denied', 'the username field did not keep the username; nothing was submitted');
      }
      if (!p) {
        await submit();
        p = await c.engine.until('the password field', () => visible(pass), 10_000);
      }
      if (new URL((await c.engine.info()).url).origin !== new URL(s.url).origin && !a.f['no-navigate']) throw new AgentError('denied', 'the sign-in page moved to another site; the password was not typed');
      await c.engine.fill(p, s.password).catch(() => { throw new AgentError('denied', 'could not fill the password field'); });
      await submit();
      await sleep(800);
      await c.engine.settle(before);
      const i = await c.engine.info();
      return t(`submitted the ${name} login\nnow at ${i.url}`, { name, url: i.url });
    }
    case 'list': {
      const l = [];
      for (const f of await readdir(dir).catch(() => [])) if (f.endsWith('.sealed')) l.push({ name: f.slice(0, -7), url: (await unseal(h.dataDir, await readFile(join(dir, f), 'utf8')).catch(() => ({ url: '(locked)' }))).url });
      return t(l.map((x) => `${x.name}  ${x.url}`).join('\n') || '(none saved)', { logins: l });
    }
    case 'show': { const s = await load(); return t(`${s.url}\nusername: ${s.username}`, { url: s.url, username: s.username }); }
    case 'delete': await rm(path(), { force: true }); return t(`removed ${name}`);
  }
  throw new AgentError('usage', 'auth save|login|list|show|delete');
} });

def({ name: 'download', group: 'Files', cat: 'download', local: true, args: '<target> <path>', flags: 'timeout:n', help: 'Click something that downloads, and save the file', async run(c, a) {
  const h = needHost(c);
  if (c.engine.opts.remote) throw new AgentError('denied', 'downloads stay on the machine the browser runs on');
  const [target, dest] = a.pos;
  if (!target || !dest) throw new AgentError('usage', 'download <target> <path>');
  const dir = join(h.dataDir, 'downloads', randomBytes(4).toString('hex'));
  await mkdir(dir, { recursive: true });
  await c.engine.cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: dir, eventsEnabled: true });
  let guid = '';
  let name = '';
  let done = '';
  const off = c.engine.onEvent((m, p) => {
    if (m === 'Browser.downloadWillBegin' && !guid) { guid = p.guid; name = p.suggestedFilename; }
    if (m === 'Browser.downloadProgress' && p.guid === guid && p.state !== 'inProgress') done = p.state;
  });
  try {
    const el = await c.engine.find(target);
    const p = await c.engine.point(el);
    await c.engine.clickAt(p.x, p.y);
    await c.engine.until('the download to start', async () => !!guid, 15_000);
    await c.engine.until('the download to finish', async () => !!done, a.f.timeout ?? 300_000);
    if (done !== 'completed') throw new AgentError('failed', 'the download was cancelled');
    let out = h.abs(dest);
    // The site picks `name`, so never let it pick a directory too.
    if ((await stat(out).catch(() => null))?.isDirectory()) out = join(out, name.replace(/[/\\]/g, '_').replace(/^\.+/, '') || 'download');
    await mkdir(dirname(out), { recursive: true });
    await rename(join(dir, guid), out).catch(async () => { await writeFile(out, await readFile(join(dir, guid))); });
    return t(`downloaded ${name} -> ${out}`, { path: out, name });
  } finally {
    off();
    await c.engine.cdp.send('Browser.setDownloadBehavior', { behavior: 'default' }).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
} });

def({ name: 'record', group: 'Files', cat: 'read', local: true, args: '<start|stop> [path.webm|path.mp4]', flags: 'fps:n', help: 'Film the page (needs ffmpeg)', async run(c, a) {
  const h = needHost(c);
  const cur = c.memory.scratch.get('record');
  if (a.pos[0] === 'start') {
    if (cur) throw new AgentError('usage', 'already recording (record stop)');
    const path = h.abs(a.pos[1] ?? `tron-${Date.now()}.webm`);
    if (!/\.(webm|mp4)$/.test(path)) throw new AgentError('usage', 'record to a .webm or .mp4');
    const fps = Math.min(Math.max(a.f.fps ?? 10, 1), 60);
    await mkdir(dirname(path), { recursive: true });
    const codec = extname(path) === '.mp4' ? ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p'] : ['-c:v', 'libvpx', '-b:v', '2M', '-deadline', 'realtime'];
    const ff = spawn('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'mjpeg', '-i', '-', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', ...codec, path], { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    ff.stderr.on('data', (d) => (err += d));
    const exited = new Promise<number>((r) => { ff.on('close', (n) => r(n ?? 1)); ff.on('error', () => { err = 'ffmpeg is not installed'; r(127); }); });
    ff.stdin.on('error', () => {});
    let frame: Buffer | undefined;
    const tab = await c.engine.tab();
    const off = c.engine.onEvent((m, p, from) => {
      if (m !== 'Page.screencastFrame' || from !== tab) return;
      frame = Buffer.from(p.data, 'base64');
      void c.engine.cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }, tab.session).catch(() => {});
    });
    frame = Buffer.from((await c.engine.screenshot({ format: 'jpeg' })).data, 'base64');
    await c.engine.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 80, everyNthFrame: 1 }, tab.session);
    // Chromium sends a frame only when something moves; repeat the last one.
    const timer = setInterval(() => { if (frame && ff.stdin.writable && ff.stdin.writableLength < 2e7) ff.stdin.write(frame); }, 1000 / fps);
    c.memory.scratch.set('record', { path, async stop() {
      clearInterval(timer);
      off();
      await c.engine.cdp.send('Page.stopScreencast', {}, tab.session).catch(() => {});
      ff.stdin.end();
      const code = await exited;
      if (code !== 0) throw new AgentError('failed', `recording failed: ${err.trim().split('\n').pop() || `ffmpeg exited ${code}`}`);
    } });
    return t(`recording -> ${path}`, { path });
  }
  if (a.pos[0] !== 'stop') throw new AgentError('usage', 'record start <path> | record stop');
  if (!cur) throw new AgentError('usage', 'not recording');
  c.memory.scratch.delete('record');
  await cur.stop();
  return t(`recorded -> ${cur.path}`, { path: cur.path });
} });

def({ name: 'profiler', group: 'Files', cat: 'read', local: true, args: '<start|stop> [path.json]', flags: 'categories:s', help: 'A performance trace for DevTools or ui.perfetto.dev', async run(c, a) {
  const h = needHost(c);
  if (a.pos[0] === 'start') {
    const cats = a.f.categories?.split(',') ?? ['devtools.timeline', 'v8.execute', 'disabled-by-default-devtools.timeline', 'disabled-by-default-v8.cpu_profiler', 'loading', 'latencyInfo', 'blink.user_timing'];
    await c.engine.send('Tracing.start', { transferMode: 'ReturnAsStream', traceConfig: { includedCategories: cats } });
    return t('profiling');
  }
  if (a.pos[0] !== 'stop') throw new AgentError('usage', 'profiler start | profiler stop [path]');
  let stream: string | undefined;
  const off = c.engine.onEvent((m, p) => { if (m === 'Tracing.tracingComplete') stream = p.stream; });
  try {
    await c.engine.send('Tracing.end');
    await c.engine.until('the trace', async () => !!stream, 30_000);
  } finally { off(); }
  const parts: Buffer[] = [];
  for (;;) {
    const r = await c.engine.send('IO.read', { handle: stream, size: 1 << 20 });
    parts.push(Buffer.from(r.data, r.base64Encoded ? 'base64' : 'utf8'));
    if (r.eof) break;
  }
  await c.engine.send('IO.close', { handle: stream }).catch(() => {});
  const p = await h.write(a.pos[1] ?? `tron-profile-${Date.now()}.json`, Buffer.concat(parts));
  return t(`profile -> ${p}`, { path: p });
} });

def({ name: 'heap', group: 'Files', cat: 'read', local: true, args: '<path.heapsnapshot>', help: 'A memory snapshot for DevTools', async run(c, a) {
  if (!a.pos[0]) throw new AgentError('usage', 'heap <path>');
  const chunks: string[] = [];
  const off = c.engine.onEvent((m, p) => { if (m === 'HeapProfiler.addHeapSnapshotChunk') chunks.push(p.chunk); });
  try { await c.engine.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false }, 120_000); } finally { off(); }
  const p = await needHost(c).write(a.pos[0], chunks.join(''));
  return t(`heap -> ${p}`, { path: p });
} });

def({ name: 'compare', group: 'Files', cat: 'read', local: true, args: '<baseline.png> [diff.png]', flags: 'threshold:n,full,selector/s:s', help: 'How far the page has moved from a saved screenshot, pixel by pixel', async run(c, a) {
  const h = needHost(c);
  if (!a.pos[0]) throw new AgentError('usage', 'compare <baseline.png>');
  const base = await h.read(a.pos[0]).catch(() => { throw new AgentError('not_found', `no such file: ${a.pos[0]}`); });
  const now = await c.engine.screenshot({ full: a.f.full, selector: a.f.selector });
  // Compare in a blank tab: the page under test may forbid data: images.
  const here = await c.engine.tab();
  const lab = await c.engine.newTab('about:blank');
  try {
    await c.engine.activate(lab, false);
    const r = await c.engine.evaluate(`(async () => {
      const load = async (b) => createImageBitmap(await (await fetch('data:image/png;base64,' + b)).blob());
      const [p, q] = await Promise.all([load(${JSON.stringify(base.toString('base64'))}), load(${JSON.stringify(now.data)})]);
      if (p.width !== q.width || p.height !== q.height) return { size: [p.width + 'x' + p.height, q.width + 'x' + q.height] };
      const px = (i) => { const c = new OffscreenCanvas(p.width, p.height), x = c.getContext('2d'); x.drawImage(i, 0, 0); return [c, x, x.getImageData(0, 0, p.width, p.height)]; };
      const [, , A] = px(p), [c, x, B] = px(q);
      let n = 0; const lim = ${Number(a.f.threshold ?? 0.1)} * 441;
      const out = x.createImageData(p.width, p.height);
      for (let i = 0; i < A.data.length; i += 4) { const d = Math.hypot(A.data[i] - B.data[i], A.data[i + 1] - B.data[i + 1], A.data[i + 2] - B.data[i + 2]); const hit = d > lim; if (hit) n++; const g = 200 + B.data[i + 1] * 0.2; out.data.set(hit ? [225, 29, 72, 255] : [g, g, g, 255], i); }
      x.putImageData(out, 0, 0);
      const buf = new Uint8Array(await (await c.convertToBlob()).arrayBuffer());
      let s = ''; for (let i = 0; i < buf.length; i += 32768) s += String.fromCharCode(...buf.subarray(i, i + 32768));
      return { n, total: p.width * p.height, png: btoa(s) };
    })()`, { top: true });
    if (r.size) return t(`different sizes: baseline ${r.size[0]}, now ${r.size[1]}`, { match: false, baseline: r.size[0], now: r.size[1] });
    const pct = Math.round((r.n / r.total) * 100_000) / 1000;
    const path = a.pos[1] ? await h.write(a.pos[1], Buffer.from(r.png, 'base64')) : undefined;
    return t(`${r.n ? `${r.n} pixels differ (${pct}%)` : 'identical'}${path ? `\ndiff -> ${path}` : ''}`, { match: r.n === 0, pixels: r.n, percent: pct, diff: path });
  } finally {
    await c.engine.closeTab(lab).catch(() => {});
    await c.engine.activate(here).catch(() => {});
  }
} });

// ── traces: do it once, replay it ─────────────────────────────────────────
interface Step { argv: string[]; target?: { role: string; name: string }; redacted?: boolean }
const REPLAYS = /^(navigate|click|fill|interact|scroll|wait|upload|state)$/;

/** Note a command that changed something. Called before it runs, while its ref still resolves. */
export function traceStep(c: Ctx, argv: string[], cat: string): (() => void) | undefined {
  const trace = c.memory.scratch.get('trace') as { steps: Step[] } | undefined;
  if (!trace || !(REPLAYS.test(cat) || argv[0] === 'find') || /^(trace|replay|auth|state)$/.test(argv[0]!)) return undefined;
  const ref = argv.find((a) => /^@e\d+$/.test(a));
  const info = ref ? c.engine.active?.refs.get(ref.slice(1)) : undefined;
  const step: Step = { argv: [...argv], ...(info ? { target: { role: info.role, name: info.name } } : {}) };
  const at = argv[0] === 'find' ? argv.findIndex((x) => x === 'fill' || x === 'type') + 1 : cat === 'fill' ? argv.length - 1 : 0;
  // Blind typing could be going into a password box, so it is never kept.
  if (at > 0 && (argv[0] === 'keyboard' || /passw|passcode|secret|token|otp|card|cvv|cvc|ssn|\bpin\b/i.test(`${argv.slice(0, at).join(' ')} ${info?.name ?? ''}`))) {
    step.argv[at] = '';
    step.redacted = true;
  }
  return () => trace.steps.push(step);
}

def({ name: 'trace', group: 'Files', cat: 'read', local: true, args: '<start|stop|status> [path.json]', help: 'Record what you do, to replay later (passwords are left out)', async run(c, a) {
  const cur = c.memory.scratch.get('trace');
  if (a.pos[0] === 'start') {
    const path = needHost(c).abs(a.pos[1] ?? `tron-${Date.now()}.trace.json`);
    const { url } = await c.engine.info();
    c.memory.scratch.set('trace', { path, steps: url.startsWith('http') ? [{ argv: ['goto', url] }] : [] });
    return t(`tracing to ${path}`, { path });
  }
  if (a.pos[0] === 'status') return t(cur ? `tracing to ${cur.path} (${cur.steps.length} steps)` : 'no active trace');
  if (a.pos[0] !== 'stop') throw new AgentError('usage', 'trace start [path] | stop | status');
  if (!cur) throw new AgentError('usage', 'no active trace');
  const path = await needHost(c).write(cur.path, JSON.stringify({ version: 2, steps: cur.steps }, null, 1));
  c.memory.scratch.delete('trace');
  return t(`stopped trace: ${path} (${cur.steps.length} steps)`, { path, steps: cur.steps.length });
} });

def({ name: 'replay', group: 'Files', cat: 'interact', local: true, args: '<path.json>', help: 'Run a trace again, finding each element by its role and name', async run(c, a) {
  const raw = await needHost(c).read(a.pos[0] ?? '').catch(() => { throw new AgentError('not_found', `no trace at ${a.pos[0]}`); });
  let steps: Step[];
  try { steps = JSON.parse(raw.toString()).steps; } catch { throw new AgentError('usage', 'not a trace file'); }
  if (!Array.isArray(steps)) throw new AgentError('usage', 'not a trace file');
  const done: string[] = [];
  for (const [i, s] of steps.entries()) {
    if (s.redacted) { done.push(`skipped ${s.argv[0]} ${s.target?.name ?? ''} (its value was not recorded)`); continue; }
    let argv = s.argv;
    if (s.target) {
      const { role, name } = s.target;
      const hit = await c.engine.until(`${role} "${name}" (step ${i + 1})`, async () => {
        const hits = (await c.engine.snapshot({ interactive: true, all: true })).elements.filter((e) => e.role === role && e.name === name);
        if (hits.length > 1) throw new AgentError('ambiguous', `step ${i + 1}: ${hits.length} elements are ${role} "${name}"`);
        return hits[0];
      });
      argv = argv.map((x) => (/^@e\d+$/.test(x) ? hit.ref : x));
    }
    await c.run(argv);
    done.push(`replayed ${s.argv.slice(0, 2).join(' ')}`);
  }
  return t(done.join('\n') || 'nothing to replay', { steps: done.length });
} });

export type { Ctx };
