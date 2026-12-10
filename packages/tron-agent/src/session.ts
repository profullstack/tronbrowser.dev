/* eslint-disable @typescript-eslint/no-explicit-any */
/** One browser session: where its files live, and how to find or start its browser. */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { resolveEndpoint, type CdpEndpoint } from './cdp.js';
import { AgentError } from './errors.js';

const run = promisify(execFile);

export const baseDir = (env = process.env) => env.TRONBROWSER_DATA ?? join(homedir(), '.tronbrowser');
export function rootDir(session: string, env = process.env): string {
  if (session === 'default') return baseDir(env);
  if (!/^[\p{L}\p{N}_-]{1,64}$/u.test(session)) throw new AgentError('usage', 'session names use letters, digits, - and _');
  return join(baseDir(env), 'sessions', session);
}
export const agentDir = (env = process.env) => join(baseDir(env), 'agent');
export const stateDir = (session: string) => join(rootDir(session), 'automation');
export function socketPath(session: string): string {
  const dir = stateDir(session);
  const id = createHash('sha256').update(dir).digest('hex').slice(0, 16);
  if (process.platform === 'win32') return `\\\\.\\pipe\\tron-agent-${id}`;
  const p = join(dir, 'agent.sock');
  // A unix socket path has room for about 100 bytes.
  return Buffer.byteLength(p) < 100 ? p : join(process.env.XDG_RUNTIME_DIR ?? tmpdir(), `tron-agent-${process.getuid?.() ?? 0}-${id}.sock`);
}

export interface LaunchOpts { headed?: boolean; profile?: string | undefined }
export interface Found { endpoint: CdpEndpoint; remote: boolean; owned: boolean; activeTargetId?: string; stop?: () => Promise<void> }

const connectFile = (s: string) => join(stateDir(s), 'connect.json');
const descriptorFile = (s: string) => join(stateDir(s), 'session.json');
const json = async (f: string): Promise<any> => readFile(f, 'utf8').then(JSON.parse).catch(() => undefined);

export async function setConnect(session: string, target: string | undefined): Promise<void> {
  if (!target) return rm(connectFile(session), { force: true });
  await mkdir(stateDir(session), { recursive: true, mode: 0o700 });
  // A c0mpute link holds the token that drives that browser.
  await writeFile(connectFile(session), JSON.stringify({ target }), { mode: 0o600 });
}

export async function descriptor(session: string): Promise<any> {
  return json(descriptorFile(session));
}
/** Keep `tron browser current` and `tron extract` on the agent's tab. */
export async function writeActive(session: string, targetId: string): Promise<void> {
  const d = await descriptor(session);
  if (d && d.activeTabId !== targetId) await writeFile(descriptorFile(session), `${JSON.stringify({ ...d, activeTabId: targetId }, null, 2)}\n`);
}

async function attached(session: string): Promise<Found | undefined> {
  const d = await descriptor(session);
  if (!d?.port) return undefined;
  try {
    return { endpoint: await resolveEndpoint(`http://${d.host ?? '127.0.0.1'}:${d.port}`), remote: false, owned: false, activeTargetId: d.activeTabId };
  } catch {
    return undefined;
  }
}

export async function findBrowser(session: string, launch: LaunchOpts | undefined): Promise<Found> {
  const c = await json(connectFile(session));
  if (c?.target) {
    const endpoint = await resolveEndpoint(c.target);
    const h = new URL(endpoint.url).hostname;
    return { endpoint, remote: !!endpoint.hello || !/^(localhost|127\.|\[?::1)/.test(h), owned: false };
  }
  const have = await attached(session);
  if (have) return have;
  if (!launch) throw new AgentError('no_session', 'no browser is running. Start one with: goto <url>');

  const tron = process.env.TRON_SESSION_BIN;
  if (tron) {
    const args = ['browser', 'launch', '--force', launch.headed ? '--headed' : '--headless'];
    if (launch.profile) args.push('--profile', launch.profile);
    const env = { ...process.env, TRONBROWSER_DATA: rootDir(session) };
    // The launched browser inherits these pipes and would hold them open, so
    // wait for the process to exit, never for its output to close.
    await new Promise<void>((ok, fail) => {
      const p = spawn(tron, args, { env, stdio: ['ignore', 'ignore', 'ignore'], detached: true });
      p.on('error', fail);
      p.on('exit', (code) => (code === 0 ? ok() : fail(new AgentError('connect_failed', `the browser did not start (see ${join(stateDir(session), 'session-browser.log')})`))));
      p.unref();
    });
    const got = await attached(session);
    if (!got) throw new AgentError('connect_failed', 'the browser started but does not answer');
    return { ...got, owned: !launch.headed, stop: async () => { await run(tron, ['browser', 'close'], { env }).catch(() => {}); } };
  }
  return launchChrome(launch);
}

export function findChrome(): string | undefined {
  const e = process.env.TRONBROWSER_BROWSER ?? process.env.CHROME_PATH;
  if (e) return e;
  const names = ['ungoogled-chromium', 'chromium', 'chromium-browser', 'google-chrome-stable', 'google-chrome', 'brave-browser', 'chrome'];
  for (const d of (process.env.PATH ?? '').split(delimiter)) for (const n of names) if (d && existsSync(join(d, n))) return join(d, n);
  return ['/opt/google/chrome/chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => existsSync(p));
}

async function launchChrome(o: LaunchOpts): Promise<Found> {
  const bin = findChrome();
  if (!bin) throw new AgentError('no_session', 'no browser found. Install TronBrowser (curl -fsSL https://tronbrowser.dev/install.sh | sh) or set CHROME_PATH');
  const temp = !o.profile;
  const dir = o.profile ? join(agentDir(), 'profiles', o.profile.replace(/[^\w-]/g, '_')) : await mkdtemp(join(tmpdir(), 'tron-agent-'));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await rm(join(dir, 'DevToolsActivePort'), { force: true });
  const extra = (process.env.TRON_AGENT_CHROME_ARGS ?? '').split(/\s+/).filter(Boolean);
  const p: ChildProcess = spawn(bin, [`--user-data-dir=${dir}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', ...(o.headed ? [] : ['--headless=new', '--window-size=1280,800']), ...extra, 'about:blank'], { stdio: 'ignore' });
  let gone = false;
  p.on('exit', () => { gone = true; });
  p.on('error', () => { gone = true; });
  const stop = async () => {
    if (!gone) {
      p.kill();
      for (let i = 0; i < 30 && !gone; i++) await new Promise((r) => setTimeout(r, 100));
      if (!gone) p.kill('SIGKILL');
    }
    if (temp) await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  };
  for (let i = 0; i < 200 && !gone; i++) {
    const [port] = (await readFile(join(dir, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n');
    if (port) {
      try {
        return { endpoint: await resolveEndpoint(port), remote: false, owned: true, stop };
      } catch { /* not listening yet */ }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  await stop();
  throw new AgentError('connect_failed', `${bin} did not start${process.platform === 'linux' ? ' (in a container or on a locked-down kernel, try TRON_AGENT_CHROME_ARGS=--no-sandbox)' : ''}`);
}
