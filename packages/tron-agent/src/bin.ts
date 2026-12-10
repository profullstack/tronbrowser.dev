#!/usr/bin/env node
/* eslint-disable @typescript-eslint/no-explicit-any */
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { help } from './commands.js';
import './local.js';
import { send } from './client.js';
import { serve, type Request, type Response } from './daemon.js';
import { serveDashboard } from './dashboard.js';
import { AgentError, exitCode } from './errors.js';
import { globals } from './globals.js';
import { serveMcp, toolArgv } from './mcp.js';
import { agentDir, baseDir, findChrome } from './session.js';
import { SKILL } from './skill.js';
import { buildId } from './client.js';

const INTRO = `tron agent: a browser for AI agents

  tron agent goto example.com
  tron agent snapshot -i
  tron agent click @e2

Sessions
  connect <port|url|c0mpute link>   Use a browser that is already running
  disconnect | close | status       Let go of it, close it, or ask
  sessions                          Sessions on this machine
  batch "cmd" "cmd" [--bail]        Several commands at once (or JSON on stdin)
  confirm <id> | deny <id>          Answer a held action
  c0mpute start [--minutes 30] --yes   Rent a browser on c0mpute and connect to it
  mcp [--tools core,network,state,files,all]   MCP server on stdio
  dashboard [--port 4848]           Watch and take over sessions in a page
  skill [install]                   Instructions for an agent (install: save for Claude Code and Codex)
  doctor                            Check the setup

Options, anywhere on the line
  --session <name>   --json   --headed   --profile <name>   --cdp <port|url>
  --allowed-domains a.com,*.a.com   --policy <file.json>   --confirm-actions click,fill
  --max-output <chars>   --content-boundaries   --observe
`;

async function stdinText(): Promise<string> {
  const parts: Buffer[] = [];
  for await (const c of process.stdin) parts.push(c as Buffer);
  return Buffer.concat(parts).toString();
}

async function sessions(): Promise<string[]> {
  const named = await readdir(join(baseDir(), 'sessions')).catch(() => [] as string[]);
  const { socketPath } = await import('./session.js');
  const { connect } = await import('node:net');
  const alive = (s: string) => new Promise<boolean>((r) => { const c = connect(socketPath(s)); c.on('connect', () => { c.destroy(); r(true); }); c.on('error', () => r(false)); });
  const all = ['default', ...named.filter((n) => !n.endsWith('-agent'))];
  const up = await Promise.all(all.map(alive));
  return all.filter((_, i) => up[i]);
}

async function c0mpute(args: string[], g: Record<string, any>): Promise<{ text: string; link: string; id: string }> {
  const m = args.indexOf('--minutes');
  const minutes = m >= 0 ? Number(args[m + 1]) : 30;
  if (args[0] !== 'start' || !Number.isInteger(minutes)) throw new AgentError('usage', 'c0mpute start [--minutes 30] --yes');
  if (!args.includes('--yes')) throw new AgentError('confirmation_required', `this rents a browser from your c0mpute balance, by the minute, for at most ${minutes} minutes (prices: https://c0mpute.com/rent/browser). Run it again with --yes`);
  const key = process.env.C0MPUTE_API_KEY ?? (await readFile(join(homedir(), '.c0mpute', 'chat.json'), 'utf8').then((t) => JSON.parse(t).key, () => undefined));
  if (!key) throw new AgentError('no_session', 'not signed in to c0mpute: run c0mpute login, or set C0MPUTE_API_KEY');
  const api = async (path: string, body?: unknown): Promise<any> => {
    const r = await fetch(`${process.env.C0MPUTE_URL ?? 'https://c0mpute.com'}/api/v1${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000) });
    const j: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new AgentError('failed', `c0mpute: ${j.message ?? j.error?.message ?? j.error ?? r.status}`);
    return j.rental ?? j;
  };
  let r = await api('/rentals', { kind: 'browser', minutes });
  for (let i = 0; i < 90 && !r.browser?.link; i++) {
    if (/ended|failed|stopped|expired/.test(r.status)) throw new AgentError('failed', `c0mpute: the browser ${r.status}`);
    if (!g.json) process.stderr.write(i ? '.' : `${r.id} starting`);
    await new Promise((x) => setTimeout(x, 2000));
    r = await api(`/rentals/${r.id}`);
  }
  if (!g.json) process.stderr.write('\n');
  if (!r.browser?.link) throw new AgentError('timeout', `${r.id} is still ${r.status}`);
  return { id: r.id, link: r.browser.link, text: `rented ${r.id} until ${r.expires_at}\nwatch: ${r.browser.view_link}\nend it: c0mpute rent stop ${r.id}` };
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === '__daemon') {
    await serve(argv[1] ?? 'default', buildId());
    return -1;
  }
  const json = argv.includes('--json');
  const print = (ok: boolean, text: string, data?: any, code?: string) => {
    if (json) process.stdout.write(`${JSON.stringify(ok ? { success: true, data: data ?? { message: text } } : { success: false, error: text, code, ...(data ? { data } : {}) })}\n`);
    else (ok ? process.stdout : process.stderr).write(text ? `${ok ? '' : 'tron: '}${text}\n` : '');
  };
  try {
    const { rest, g } = globals(argv);
    const [cmd, ...args] = rest;
    const session = String(g.session ?? process.env.TRON_AGENT_SESSION ?? 'default');
    const env = (k: string) => process.env[`TRON_AGENT_${k}`];
    const max = g['max-output'] ?? env('MAX_OUTPUT');
    const policy = g.policy ?? env('POLICY');
    const settings: Request['settings'] = Object.fromEntries(Object.entries({ allowedDomains: g['allowed-domains'] ?? env('ALLOWED_DOMAINS'), policy: policy ? resolve(String(policy)) : undefined, confirm: g['confirm-actions'] ?? env('CONFIRM_ACTIONS'), maxOutput: max ? Number(max) : undefined, boundaries: g['content-boundaries'] ?? (env('CONTENT_BOUNDARIES') === '1' || undefined) }).filter(([, v]) => v !== undefined));
    const run = async (s: string, a: string[], more: Partial<Request> = {}): Promise<Response> => send(s, { argv: a, cwd: process.cwd(), settings, launch: { headed: g.headed ?? env('HEADED') === '1', ...(g.profile ? { profile: g.profile } : {}) }, observe: g.observe ?? env('OBSERVE') === '1', ...more });

    if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { print(true, args[0] ? help(args[0]) : `${INTRO}\n${help()}`); return 0; }
    if (args.includes('--help') && !args.includes('--')) { print(true, help(cmd)); return 0; }
    switch (cmd) {
      case 'sessions': { const l = await sessions(); print(true, l.join('\n') || '(none running)', { sessions: l }); return 0; }
      case 'skill': case 'skills': {
        if (args[0] !== 'install') { print(true, SKILL); return 0; }
        const where = [join(homedir(), '.claude', 'skills', 'tron-agent'), join(homedir(), '.agents', 'skills', 'tron-agent')];
        for (const d of where) { await mkdir(d, { recursive: true }); await writeFile(join(d, 'SKILL.md'), SKILL); }
        print(true, where.map((d) => `saved ${d}/SKILL.md`).join('\n'));
        return 0;
      }
      case 'mcp': {
        if (args[0] === 'call') {
          const r = await run(session, toolArgv(args[1] ?? '', JSON.parse(args[2] === '-' ? await stdinText() : args[2] ?? '{}')));
          print(r.ok, r.ok ? r.text : r.error ?? '', r.data, r.errorCode);
          return r.code;
        }
        const i = args.indexOf('--tools');
        await serveMcp(i >= 0 ? args[i + 1] ?? 'core' : 'core', '1', (a) => run(session, a, { image: true }));
        return 0;
      }
      case 'dashboard': {
        const i = args.indexOf('--port');
        const url = await serveDashboard(i >= 0 ? Number(args[i + 1]) : 4848, sessions, (s, a) => run(s, a, { image: true, ...(a[0] === 'screenshot' ? { argv: ['screenshot', join(agentDir(), 'dashboard.jpeg'), ...a.slice(1)] } : {}) }));
        print(true, `${url}\n(Ctrl-C stops it; the link works only on this machine)`);
        return -1;
      }
      case 'doctor': {
        const tron = process.env.TRON_SESSION_BIN;
        const checks: [string, boolean, string][] = [
          ['node', Number(process.versions.node.split('.')[0]) >= 22, process.version],
          ['browser', !!(tron ?? findChrome()), tron ? `TronBrowser (${tron})` : findChrome() ?? 'none found: install TronBrowser or set CHROME_PATH'],
        ];
        const s = await run(session, ['status']);
        checks.push(['session process', s.ok, s.ok ? s.text : s.error ?? '']);
        if (s.ok && !s.data.running) {
          const t = await send('doctor', { argv: ['goto', 'about:blank'], cwd: process.cwd() });
          checks.push(['starts a page', t.ok, t.ok ? 'yes' : t.error ?? '']);
          await send('doctor', { argv: ['close'], cwd: process.cwd() }).catch(() => {});
        }
        const good = checks.every((c) => c[1]);
        print(true, checks.map(([n, ok, d]) => `${ok ? 'ok  ' : 'FAIL'}  ${n}: ${d}`).join('\n'), { ok: good, checks: checks.map(([name, ok, detail]) => ({ name, ok, detail })) });
        return good ? 0 : 1;
      }
      case 'c0mpute': {
        const b = await c0mpute(args, g);
        const r = await run(session, ['connect', b.link]);
        print(r.ok, r.ok ? `${b.text}\n${r.text}` : `${b.text}\n${r.error}`, { id: b.id, link: b.link, ...r.data }, r.errorCode);
        return r.code;
      }
    }
    const wantsStdin = (cmd === 'batch' && !args.some((a) => !a.startsWith('--'))) || args.includes('--stdin') || args.includes('--password-stdin') || (cmd === 'eval' && args[0] === '-');
    const r = await run(session, rest, { ...(wantsStdin ? { stdin: await stdinText() } : {}), ...(g.cdp ? { cdp: String(g.cdp) } : {}) });
    print(r.ok, r.ok ? r.text : r.error ?? 'failed', r.data, r.errorCode);
    return r.code;
  } catch (e) {
    const err = e instanceof AgentError ? e : new AgentError('failed', e instanceof Error ? e.message : String(e));
    print(false, err.message, err.data, err.code);
    return exitCode(err.code);
  }
}

const code = await main(process.argv.slice(2));
if (code >= 0) process.exitCode = code;
