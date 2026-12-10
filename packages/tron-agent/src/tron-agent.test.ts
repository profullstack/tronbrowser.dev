import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { globals } from './globals.js';
import { Cdp, resolveEndpoint } from './cdp.js';
import { COMMANDS, categories, diffLines, findCommand, inputSchema, parse, runCommand, toArgv, type Ctx } from './commands.js';
import { traceStep } from './local.js';
import { domainAllowed, Engine, globToRegex } from './engine.js';
import { parseKey } from './keys.js';
import { findChrome } from './session.js';
import { splitLine } from './split.js';

describe('command lines', () => {
  it('rejects options it does not know, and takes text after --', () => {
    expect(() => parse(['@e1', '--nope'], '')).toThrow(/unknown option/);
    expect(parse(['@e1', '--', '--json'], '').pos).toEqual(['@e1', '--json']);
    expect(parse(['-100', '-i', '-d', '3'], 'interactive/i,depth/d:n')).toEqual({ pos: ['-100'], f: { interactive: true, depth: 3 } });
    expect(parse(['--full', 'false'], 'full').f.full).toBe(false);
  });
  it('lifts session options from anywhere, but not from literal text', () => {
    expect(globals(['fill', '--session', 'x', '@e1', '--', '--json'])).toEqual({ rest: ['fill', '@e1', '--', '--json'], g: { session: 'x' } });
  });
  it('splits quoted lines', () => {
    expect(splitLine(`fill "#a b" 'it "is"' "" x\\ y`)).toEqual(['fill', '#a b', 'it "is"', '', 'x y']);
    expect(() => splitLine('a "b')).toThrow(/unclosed/);
  });
  it('keeps names unique and tool arguments from becoming options', () => {
    const names = COMMANDS.flatMap((c) => [c.name, ...(c.alias ?? [])]);
    expect(new Set(names).size).toBe(names.length);
    const fill = findCommand('fill')!;
    expect(inputSchema(fill).required).toEqual(['target', 'text']);
    expect(toArgv(fill, { target: '@e1', text: '--json' })).toEqual(['fill', '--', '@e1', '--json']);
    expect(toArgv(findCommand('snapshot')!, { interactive: true, depth: 2 })).toEqual(['snapshot', '--interactive=true', '--depth=2', '--']);
  });
  it('asks the policy about what a command really does', () => {
    const cat = (n: string, argv: string[]) => { const c = findCommand(n)!; return categories(c, parse(argv, c.flags ?? '')); };
    expect(cat('find', ['role', 'button', 'click'])).toContain('click');
    expect(cat('find', ['nth', '1', 'a', 'fill', 'x'])).toContain('fill');
    expect(cat('wait', ['--fn', 'x'])).toContain('eval');
  });
});

describe('traces', () => {
  it('leave secrets out', () => {
    const steps: { argv: string[] }[] = [];
    const refs = new Map([['e1', { role: 'textbox', name: 'Password' }]]);
    const c = { engine: { active: { refs } }, memory: { pending: new Map(), scratch: new Map([['trace', { steps }]]) } } as unknown as Ctx;
    for (const [argv, cat] of [[['fill', '@e1', 'hunter2'], 'fill'], [['find', 'label', 'Password', 'fill', 'hunter2'], 'get'], [['keyboard', 'type', 'hunter2'], 'fill'], [['fill', '#email', 'a@b.c'], 'fill']] as const) traceStep(c, [...argv], cat)?.();
    expect(JSON.stringify(steps)).not.toContain('hunter2');
    expect(JSON.stringify(steps)).toContain('a@b.c');
  });
});

describe('helpers', () => {
  it('matches domains', () => {
    expect(domainAllowed('https://a.com/x', ['a.com'])).toBe(true);
    expect(domainAllowed('https://x.a.com', ['a.com'])).toBe(false);
    expect(domainAllowed('https://x.a.com', ['*.a.com'])).toBe(true);
    expect(domainAllowed('https://nota.com', ['*.a.com'])).toBe(false);
    expect(domainAllowed('file:///etc/passwd', ['a.com'])).toBe(false);
  });
  it('matches URL globs', () => {
    expect(globToRegex('**/api/*').test('https://x.com/v1/api/me')).toBe(true);
    expect(globToRegex('**/api/*').test('https://x.com/api/a/b')).toBe(false);
    expect(globToRegex('?q=1').test('https://x.com/?q=1')).toBe(true);
  });
  it('reads keys', () => {
    expect(parseKey('A')).toMatchObject({ key: 'A', code: 'KeyA', modifiers: 8, text: 'A' });
    expect(parseKey('Control+Shift+k')).toMatchObject({ key: 'K', modifiers: 10 });
    expect(parseKey('Control+a').text).toBeUndefined();
    expect(parseKey('+').key).toBe('+');
    expect(() => parseKey('Nope')).toThrow(/unknown key/);
  });
  it('diffs lines', () => {
    expect(diffLines('a\nb\nc', 'a\nx\nc')).toBe('- b\n+ x');
    expect(diffLines('a', 'a')).toBe('');
  });
  it('turns a c0mpute link into a gateway hello, and refuses watch-only links', async () => {
    const link = (m: string) => `https://c0mpute.com/browse#b=${Buffer.from(JSON.stringify({ v: 1, id: 'rent_abc', w: 'peer', a: 'f'.repeat(64), m, e: 1 })).toString('base64url')}`;
    const ep = await resolveEndpoint(link('control'), 'https://gw.example');
    expect(ep.url).toBe('wss://gw.example/browse/v1/ws');
    expect(JSON.parse(ep.hello!)).toEqual({ v: 1, w: 'peer', id: 'rent_abc', token: 'f'.repeat(64) });
    await expect(resolveEndpoint(link('view'))).rejects.toThrow(/watch-only/);
  });
});

const chrome = findChrome();
// A CI image's chromium may be a stub that cannot start; a real page is the only test worth having.
describe.skipIf(!chrome || !existsSync(chrome))('a real browser', () => {
  let site: Server, proc: ChildProcess, dir: string, engine: Engine, base: string, up = false;
  const ctx = (): Ctx => ({ engine, memory: { pending: new Map(), scratch: new Map() }, run: async () => ({}) });
  const run = async (line: string) => (await runCommand(ctx(), splitLine(line))).text ?? '';
  const PAGE = `<!doctype html><title>T</title><h1>Hi</h1><form onsubmit="event.preventDefault();o.textContent=em.value+cb.checked"><label>Email <input id=em></label><label><input id=cb type=checkbox> Agree</label><button>Send</button></form><p id=o></p><button onclick="o.textContent=confirm('Sure?')">Ask</button><a href=/two>Two</a><input type=file style="display:none" aria-label=CV><x-e></x-e><iframe src=/frame></iframe><div id=cov style="position:relative"><button id=under>Under</button><div style="position:absolute;inset:0">Over</div></div><script>customElements.define('x-e',class extends HTMLElement{constructor(){super().attachShadow({mode:'open'}).innerHTML='<button onclick="document.getElementById(\\'o\\').textContent=\\'shadow\\'">Deep</button>'}})</script>`;
  beforeAll(async () => {
    site = createServer((q, r) => r.writeHead(200, { 'content-type': 'text/html' }).end(q.url === '/two' ? '<title>Two</title><h1>Two</h1>' : q.url === '/frame' ? '<button onclick="this.textContent=`pressed`">Inner</button>' : PAGE)).listen(0);
    base = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
    dir = await mkdtemp(join(tmpdir(), 'tron-agent-test-'));
    proc = spawn(chrome!, [`--user-data-dir=${dir}`, '--remote-debugging-port=0', '--headless=new', '--no-sandbox', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
    proc.on('error', () => {});
    for (let i = 0; i < 150; i++) {
      const [port] = (await readFile(join(dir, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n');
      if (port) {
        engine = await Engine.open(await Cdp.connect(await resolveEndpoint(port)), { timeoutMs: 8000 });
        up = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!up) console.warn('chrome did not start here; browser tests did not run');
  }, 40_000);
  afterAll(async () => {
    engine?.cdp.close();
    proc?.kill('SIGKILL');
    site?.close();
    await new Promise((r) => setTimeout(r, 300));
    await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  });
  const live = (name: string, fn: () => Promise<void>) => it(name, async (t) => { if (!up) return t.skip(); await fn(); }, 40_000);
  const ref = (text: string, what: string) => new RegExp(`(@e\\d+) ${what}`).exec(text)![1]!;

  live('fills a form by ref and label', async () => {
    await run(`goto ${base}`);
    const s = await run('snapshot -i');
    expect(s).toMatch(/@e\d+ file "CV"/);
    await run(`fill ${ref(s, 'textbox "Email"')} "a b"`);
    await run('find label Agree check');
    await run('find role button click --name Send');
    expect(await run('get text #o')).toBe('a btrue');
  });
  live('reaches into shadow roots and iframes', async () => {
    await run('click text=Deep');
    expect(await run('get text #o')).toBe('shadow');
    await run(`click ${ref(await run('snapshot -i'), 'button "Inner"')}`);
    expect(await run('snapshot -i')).toContain('button "pressed"');
  });
  live('keeps a ref while its element lives, and never reuses a dead one', async () => {
    const a = ref(await run('snapshot -i'), 'link "Two"');
    expect(ref(await run('snapshot -i'), 'link "Two"')).toBe(a);
    expect(await run(`click ${a}`)).toContain('/two');
    await expect(run(`click ${a}`)).rejects.toMatchObject({ code: 'stale_ref' });
    await run('back');
  });
  live('names what is covering an element', async () => {
    await expect(run('click #under')).rejects.toMatchObject({ code: 'covered' });
  });
  live('holds a confirm open until it is answered', async () => {
    expect(await run('click text=Ask')).toContain('dialog open');
    await expect(run('snapshot')).rejects.toMatchObject({ code: 'dialog_open' });
    await run('dialog accept');
    expect(await run('get text #o')).toBe('true');
  });
  live('evaluates promises and top-level await', async () => {
    expect(await run('eval "Promise.resolve({a:1})"')).toContain('"a": 1');
    expect(await run('eval "const q = await 2; q * 3"')).toBe('6');
    expect(await run('eval "const q = await 2; q * 4"')).toBe('8');
  });
  live('fences requests in', async () => {
    engine.opts.allowedDomains = ['127.0.0.1'];
    await engine.refreshFetch();
    expect(await run(`eval "fetch('http://localhost:1/').then(() => 'out', () => 'blocked')"`)).toBe('blocked');
    await expect(run('goto https://example.com')).rejects.toMatchObject({ code: 'denied' });
    delete engine.opts.allowedDomains;
    await engine.refreshFetch();
  });
  live('refuses files on someone else\'s browser', async () => {
    engine.opts.remote = true;
    for (const c of ['goto file:///etc/passwd', 'tab new file:///etc/passwd', 'upload input x', 'state save x', 'pdf x', 'initscript add --file /etc/passwd', 'eval --file /etc/passwd']) await expect(run(c), c).rejects.toMatchObject({ code: 'denied' });
    engine.opts.remote = false;
  });
});
