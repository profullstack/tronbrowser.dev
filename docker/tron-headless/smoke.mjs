// Smoke test for a running tron-headless container, from OUTSIDE it, the way a
// c0mpute node uses it. Node 22+ (global WebSocket and fetch), no dependencies.
//
//   node docker/tron-headless/smoke.mjs [http://127.0.0.1:9222] [--version 3.23.0] [--quick] [--out shot.png]
//
// Full run (exits non-zero on the first missing step):
//   - /json/version answers by IP Host header; its User-Agent names TronBrowser <version>
//   - the INITIAL page target attaches and answers Page.enable (the first-tab fix)
//   - the initial page is TronBrowser's New Tab page (the ai-sidebar extension's newtab.html)
//   - TronBrowser's extension service worker is a target; the extension's manifest is "TronBrowser" <version>
//   - Target.createTarget chrome://newtab/ also lands on TronBrowser's New Tab page
//   - Page.navigate https://example.com renders "Example Domain"
//   - a screencast frame (JPEG) and Page.captureScreenshot (PNG)
//   - on a tall data: page, Input.dispatchMouseEvent click and mouseWheel each change scrollY
// --quick stops after the first-tab check (for the start-it-N-times loop).
import { writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv.splice(i, 2)[1] : ''; };
const flag = (name) => { const i = argv.indexOf(name); if (i < 0) return false; argv.splice(i, 1); return true; };
const wantVersion = opt('--version').replace(/^v/, '');
const out = opt('--out');
const quick = flag('--quick');
const base = argv[0] || 'http://127.0.0.1:9222';

const fail = (msg) => { console.error(`smoke: FAIL: ${msg}`); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deadline = (ms, what) => new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout: ${what}`)), ms));

async function version() {
  const until = Date.now() + 90_000;
  let last;
  while (Date.now() < until) {
    try {
      const res = await fetch(`${base}/json/version`);
      if (res.ok) return await res.json();
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = e.message;
    }
    await sleep(500);
  }
  fail(`/json/version never answered (${last})`);
}

const info = await version();
console.log(`smoke: ${info.Browser} ${info['Protocol-Version']}`);
console.log(`smoke: UA ${info['User-Agent']}`);
if (!(info.webSocketDebuggerUrl || '').startsWith(`ws://${new URL(base).host}/devtools/browser/`)) {
  fail(`unexpected webSocketDebuggerUrl ${info.webSocketDebuggerUrl}`);
}
const uaVersion = (/ TronBrowser\/(\S+)/.exec(info['User-Agent'] || '') || [])[1];
if (!uaVersion) fail('User-Agent does not name TronBrowser');
if (wantVersion && uaVersion !== wantVersion) fail(`User-Agent says TronBrowser/${uaVersion}, want ${wantVersion}`);
if (/HeadlessChrome/.test(info['User-Agent'])) fail('User-Agent says HeadlessChrome');

const ws = new WebSocket(info.webSocketDebuggerUrl);
await Promise.race([
  new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws error')); }),
  deadline(10_000, 'ws open'),
]);

let nextId = 0;
const pending = new Map();
const waiters = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { res, rej } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? rej(new Error(`${msg.error.message} (${msg.error.code})`)) : res(msg.result);
    return;
  }
  for (const w of waiters.slice()) {
    if (w.method === msg.method && (!w.sessionId || w.sessionId === msg.sessionId)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.res(msg);
    }
  }
};
const send = (method, params = {}, sessionId, ms = 30_000) => {
  const id = ++nextId;
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  return Promise.race([new Promise((res, rej) => pending.set(id, { res, rej })), deadline(ms, method)]);
};
const once = (method, sessionId) => Promise.race([
  new Promise((res) => waiters.push({ method, sessionId, res })), deadline(30_000, method),
]);
const evaluate = async (expression, sessionId) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
  if (r.exceptionDetails) throw new Error(`${expression}: ${r.exceptionDetails.text}`);
  return r.result.value;
};

// --- The first tab: the one the node attaches to first. ---
const { targetInfos } = await send('Target.getTargets');
const pages = targetInfos.filter((t) => t.type === 'page');
if (pages.length !== 1) fail(`want exactly one page target at start, got ${pages.length} (${pages.map((p) => p.url).join(', ')})`);
const first = pages[0];
const { sessionId } = await send('Target.attachToTarget', { targetId: first.targetId, flatten: true });
const t0 = Date.now();
await send('Page.enable', {}, sessionId, 10_000).catch((e) => fail(`initial tab did not answer Page.enable (${e.message})`));
console.log(`smoke: initial tab ${first.targetId} answered Page.enable in ${Date.now() - t0} ms (${first.url})`);
if (quick) { ws.close(); console.log('smoke: OK (quick)'); process.exit(0); }

// --- It is TronBrowser: the New Tab page and the extension. ---
const ntpHref = await evaluate('location.href', sessionId);
const ntp = /^chrome-extension:\/\/([a-p]{32})\/newtab\.html/.exec(ntpHref);
if (!ntp) fail(`initial tab is not TronBrowser's New Tab page: ${ntpHref}`);
const extId = ntp[1];
const manifest = await evaluate('JSON.stringify({name: chrome.runtime.getManifest().name, version: chrome.runtime.getManifest().version})', sessionId).then(JSON.parse);
if (manifest.name !== 'TronBrowser') fail(`New Tab extension is ${JSON.stringify(manifest)}`);
if (wantVersion && manifest.version !== wantVersion) fail(`extension version ${manifest.version}, want ${wantVersion}`);
console.log(`smoke: New Tab ${ntpHref} (extension ${manifest.name} ${manifest.version}, title ${JSON.stringify(await evaluate('document.title', sessionId))})`);

let workers = [];
for (let i = 0; i < 20 && !workers.length; i++) {
  const all = (await send('Target.getTargets')).targetInfos;
  workers = all.filter((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${extId}/`));
  if (!workers.length) {
    // MV3 workers stop when idle; poke the extension so it is listed.
    await evaluate('chrome.runtime.sendMessage({type: "__smoke_ping"}).catch(() => 0), 1', sessionId).catch(() => 0);
    await sleep(250);
  }
}
if (!workers.length) fail(`no service worker target for TronBrowser extension ${extId}`);
const others = (await send('Target.getTargets')).targetInfos
  .filter((t) => t.url.startsWith('chrome-extension://') && !t.url.startsWith(`chrome-extension://${extId}/`));
console.log(`smoke: extension targets: ${workers.map((w) => w.url).join(', ')}${others.length ? `; others: ${others.map((t) => `${t.type} ${t.url}`).join(', ')}` : ''}`);

// A new tab made by the node lands on the same page.
const { targetId: ntId } = await send('Target.createTarget', { url: 'chrome://newtab/' });
const { sessionId: ntS } = await send('Target.attachToTarget', { targetId: ntId, flatten: true });
await send('Page.enable', {}, ntS);
let ntHref = '';
for (let i = 0; i < 40 && !/^chrome-extension:/.test(ntHref); i++) { ntHref = await evaluate('location.href', ntS); await sleep(250); }
if (!ntHref.startsWith(`chrome-extension://${extId}/newtab.html`)) fail(`Target.createTarget chrome://newtab/ landed on ${ntHref}`);
await send('Target.closeTarget', { targetId: ntId });
console.log(`smoke: new tab -> ${ntHref}`);

// --- A real site. ---
{
  const loaded = once('Page.loadEventFired', sessionId);
  const nav = await send('Page.navigate', { url: 'https://example.com/' }, sessionId);
  if (nav.errorText) fail(`navigate example.com: ${nav.errorText}`);
  await loaded;
  const text = await evaluate('document.title + " | " + document.body.innerText', sessionId);
  if (!/Example Domain/.test(text)) fail(`example.com did not render: ${text.slice(0, 200)}`);
  console.log('smoke: example.com rendered "Example Domain"');
}

// --- Screencast frame + screenshot. ---
{
  const frame = once('Page.screencastFrame', sessionId);
  await send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 640, maxHeight: 400, everyNthFrame: 1 }, sessionId);
  await evaluate('document.body.style.background = "#a6ff1a"', sessionId);
  const f = await frame;
  await send('Page.screencastFrameAck', { sessionId: f.params.sessionId }, sessionId);
  await send('Page.stopScreencast', {}, sessionId);
  if (!f.params.data || Buffer.from(f.params.data, 'base64').subarray(0, 2).toString('hex') !== 'ffd8') fail('screencast frame is not a JPEG');
  console.log(`smoke: screencast frame ${f.params.metadata.deviceWidth}x${f.params.metadata.deviceHeight}`);
  const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
  const png = Buffer.from(shot.data, 'base64');
  if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') fail('screenshot is not a PNG');
  if (png.length < 1000) fail(`screenshot suspiciously small (${png.length} bytes)`);
  if (out) writeFileSync(out, png);
  console.log(`smoke: screenshot ${png.length} bytes${out ? ` -> ${out}` : ''}`);
}

// --- Input: a trusted click and a wheel scroll both move scrollY. ---
{
  const html = '<!doctype html><title>tall</title><body style="margin:0">'
    + '<button id=b style="position:fixed;left:0;top:0;width:200px;height:100px" onclick="window.scrollBy(0,700);window.clicked=1">jump</button>'
    + '<div style="height:6000px;background:linear-gradient(#34e7ff,#a6ff1a)"></div>';
  const loaded = once('Page.loadEventFired', sessionId);
  await send('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` }, sessionId);
  await loaded;
  const y0 = await evaluate('scrollY', sessionId);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x: 100, y: 50, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1 }, sessionId);
  }
  let y1 = y0;
  for (let i = 0; i < 20 && y1 === y0; i++) { await sleep(100); y1 = await evaluate('scrollY', sessionId); }
  if (!(y1 > y0) || (await evaluate('window.clicked', sessionId)) !== 1) fail(`click did not scroll (scrollY ${y0} -> ${y1})`);
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 400, y: 400, deltaX: 0, deltaY: 900 }, sessionId);
  let y2 = y1;
  for (let i = 0; i < 30 && y2 === y1; i++) { await sleep(100); y2 = await evaluate('scrollY', sessionId); }
  if (!(y2 > y1)) fail(`mouseWheel did not scroll (scrollY ${y1} -> ${y2})`);
  console.log(`smoke: input: click scrollY ${y0} -> ${y1}, wheel -> ${y2}`);
}

ws.close();
console.log('smoke: OK');
process.exit(0);
