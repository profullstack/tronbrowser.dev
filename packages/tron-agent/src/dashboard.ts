/* eslint-disable @typescript-eslint/no-explicit-any */
/** `tron agent dashboard`: watch the sessions on this machine, and take over. */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { Response } from './daemon.js';

const PAGE = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>tron agent</title><style>:root{color-scheme:dark light;font:14px system-ui}body{margin:0;display:grid;grid-template-rows:auto 1fr;height:100dvh}header{display:flex;gap:.5rem;padding:.5rem;align-items:center;flex-wrap:wrap}input{flex:1;min-width:8rem}input,button,select{font:inherit;padding:.4rem .6rem}main{overflow:auto;background:#111;display:grid;place-items:start center}img{max-width:100%;cursor:crosshair}pre{margin:0;padding:.4rem .6rem;white-space:pre-wrap}</style><header><select id=s aria-label=Session></select><input id=u placeholder="URL" aria-label=URL><button id=go>Go</button><input id=k placeholder="type into the page, Enter sends" aria-label=Type><button id=x>Close session</button></header><main><img id=i alt="live page"><pre id=m></pre></main><script>
const t=new URLSearchParams(location.hash.slice(1)).get('t');const $=(i)=>document.getElementById(i);
const call=(argv)=>fetch('/run',{method:'POST',headers:{'content-type':'application/json','x-token':t},body:JSON.stringify({session:$('s').value,argv})}).then(r=>r.json());
async function sessions(){const l=await(await fetch('/sessions',{headers:{'x-token':t}})).json();const v=$('s').value;$('s').replaceChildren(...l.map(n=>new Option(n,n)));if(l.includes(v))$('s').value=v;}
async function tick(){try{if($('s').value&&!document.hidden){const r=await call(['screenshot','--format','jpeg','--quality','60']);$('m').textContent=r.ok?'':r.error;if(r.image)$('i').src='data:'+r.image.mimeType+';base64,'+r.image.data;}}catch(e){$('m').textContent=String(e)}setTimeout(tick,700)}
$('i').onclick=(e)=>{const r=$('i').getBoundingClientRect();call(['mouse','click',String(Math.round((e.clientX-r.left)*$('i').naturalWidth/r.width)),String(Math.round((e.clientY-r.top)*$('i').naturalHeight/r.height))])};
$('go').onclick=()=>call(['goto',$('u').value]);$('u').onkeydown=(e)=>e.key==='Enter'&&$('go').click();
$('k').onkeydown=async(e)=>{if(e.key!=='Enter')return;const v=$('k').value;$('k').value='';await call(v?['keyboard','type','--',v]:['press','Enter'])};
$('x').onclick=()=>confirm('Close this browser?')&&call(['close']);
sessions().then(tick);setInterval(sessions,5000);</script>`;

export function serveDashboard(port: number, list: () => Promise<string[]>, run: (session: string, argv: string[]) => Promise<Response>): Promise<string> {
  const token = randomBytes(18).toString('base64url');
  const good = (v: unknown) => typeof v === 'string' && v.length === token.length && timingSafeEqual(Buffer.from(v), Buffer.from(token));
  const server = createServer((req, res) => {
    const reply = (code: number, body: unknown, type = 'application/json') => res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' }).end(typeof body === 'string' ? body : JSON.stringify(body));
    // A rebinding page arrives under its own name, so the name must be ours.
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host ?? '')) return reply(403, 'no');
    if (req.method === 'GET' && req.url === '/') return reply(200, PAGE, 'text/html; charset=utf-8');
    if (!good(req.headers['x-token'])) return reply(403, { error: 'open the link tron agent dashboard printed' });
    if (req.url === '/sessions') return void list().then((l) => reply(200, l));
    if (req.method !== 'POST' || req.url !== '/run') return reply(404, 'no');
    let body = '';
    req.on('data', (d) => { body += d; if (body.length > 1e5) req.destroy(); });
    req.on('end', () => {
      let q: any;
      try { q = JSON.parse(body); } catch { return reply(400, 'no'); }
      if (!Array.isArray(q.argv) || !/^(screenshot|mouse|goto|keyboard|press|close)$/.test(q.argv[0])) return reply(400, 'no');
      run(String(q.session), q.argv.map(String)).then((r) => reply(200, r), (e) => reply(200, { ok: false, error: String(e.message ?? e) }));
    });
  });
  return new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => ok(`http://127.0.0.1:${(server.address() as any).port}/#t=${token}`));
  });
}
