// Smoke test for a running tron-headless container, from OUTSIDE it, the way a
// c0mpute node uses it: /json/version → browser ws URL → attach to the page
// (flatten) → navigate → screencast frame → screenshot. Node 22+ (global WebSocket).
//
//   node docker/tron-headless/smoke.mjs [http://127.0.0.1:9222] [out.png]
import { writeFileSync } from 'node:fs';

const base = process.argv[2] || 'http://127.0.0.1:9222';
const out = process.argv[3] || '';
const fail = (msg) => { console.error(`smoke: FAIL: ${msg}`); process.exit(1); };
const deadline = (ms, what) => new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout: ${what}`)), ms));

async function version() {
  const until = Date.now() + 60_000;
  let last;
  while (Date.now() < until) {
    try {
      const res = await fetch(`${base}/json/version`);
      if (res.ok) return await res.json();
      last = `HTTP ${res.status}`;
    } catch (e) {
      last = e.message;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  fail(`/json/version never answered (${last})`);
}

const info = await version();
console.log(`smoke: ${info.Browser} ${info['Protocol-Version']}`);
if (!(info.webSocketDebuggerUrl || '').startsWith(`ws://${new URL(base).host}/devtools/browser/`)) {
  fail(`unexpected webSocketDebuggerUrl ${info.webSocketDebuggerUrl}`);
}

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
const send = (method, params = {}, sessionId) => {
  const id = ++nextId;
  ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  return Promise.race([new Promise((res, rej) => pending.set(id, { res, rej })), deadline(30_000, method)]);
};
const once = (method, sessionId) => Promise.race([
  new Promise((res) => waiters.push({ method, sessionId, res })), deadline(30_000, method),
]);

const { targetInfos } = await send('Target.getTargets');
const page = targetInfos.find((t) => t.type === 'page');
if (!page) fail(`no page target (targets: ${targetInfos.map((t) => t.type).join(',')})`);
console.log(`smoke: page target ${page.targetId} ${page.url}`);

const { sessionId } = await send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
await send('Page.enable', {}, sessionId);
const html = '<!doctype html><title>tron-headless smoke</title><body style="background:#34e7ff"><h1>tron-headless 🌱 日本語</h1>';
const loaded = once('Page.loadEventFired', sessionId);
await send('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` }, sessionId);
await loaded;
const { result } = await send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, sessionId);
if (result.value !== 'tron-headless smoke') fail(`title is ${JSON.stringify(result.value)}`);
console.log('smoke: navigated');

const frame = once('Page.screencastFrame', sessionId);
await send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 640, maxHeight: 400, everyNthFrame: 1 }, sessionId);
// A static page only paints once; nudge a repaint so a frame is produced.
await send('Runtime.evaluate', { expression: 'document.body.style.background = "#a6ff1a"' }, sessionId);
const f = await frame;
await send('Page.screencastFrameAck', { sessionId: f.params.sessionId }, sessionId);
await send('Page.stopScreencast', {}, sessionId);
if (!f.params.data || Buffer.from(f.params.data, 'base64').subarray(0, 2).toString('hex') !== 'ffd8') {
  fail('screencast frame is not a JPEG');
}
console.log(`smoke: screencast frame ${f.params.metadata.deviceWidth}x${f.params.metadata.deviceHeight}`);

const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
const png = Buffer.from(shot.data, 'base64');
if (png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') fail('screenshot is not a PNG');
if (png.length < 1000) fail(`screenshot suspiciously small (${png.length} bytes)`);
if (out) writeFileSync(out, png);
console.log(`smoke: screenshot ${png.length} bytes${out ? ` -> ${out}` : ''}`);

ws.close();
console.log('smoke: OK');
process.exit(0);
