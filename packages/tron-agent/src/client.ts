import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { AgentError } from './errors.js';
import type { Request, Response } from './daemon.js';
import { socketPath } from './session.js';

const BIN = fileURLToPath(new URL('./bin.js', import.meta.url));
/** Changes on upgrade, so an old daemon is replaced rather than talked to. */
export const buildId = (): string => {
  const s = statSync(fileURLToPath(new URL('./daemon.js', import.meta.url)));
  return `${s.size}-${Math.round(s.mtimeMs)}`;
};

function ask(path: string, req: Request): Promise<Response> {
  return new Promise((ok, fail) => {
    const s = connect(path);
    let buf = '';
    let sent = false;
    s.setEncoding('utf8');
    s.on('connect', () => { sent = true; s.write(`${JSON.stringify(req)}\n`); });
    s.on('data', (d: string) => (buf += d));
    s.on('error', (e) => fail(sent ? new AgentError('outcome_unknown', `lost the session mid-command: ${e.message}`) : e));
    s.on('close', () => {
      if (!sent) return;
      // Sent but unanswered: it may have happened, so never silently retry.
      try { ok(JSON.parse(buf)); } catch { fail(new AgentError('outcome_unknown', 'the session ended before it answered; the command may have run')); }
    });
  });
}

export async function send(session: string, req: Omit<Request, 'build'>): Promise<Response> {
  const path = socketPath(session);
  const full: Request = { ...req, build: buildId() };
  for (let attempt = 0; ; attempt++) {
    let started = false;
    const end = Date.now() + 10_000;
    let res: Response | undefined;
    while (!res) {
      try {
        res = await ask(path, full);
      } catch (e) {
        if (e instanceof AgentError) throw e;
        if (!started) {
          const p = spawn(process.execPath, [BIN, '__daemon', session], { detached: true, stdio: 'ignore', env: process.env });
          p.unref();
          started = true;
        }
        if (Date.now() > end) throw new AgentError('failed', 'the session process did not start');
        await new Promise((r) => setTimeout(r, 60));
      }
    }
    if (!res.restart) return res;
    if (attempt > 3) throw new AgentError('failed', 'could not replace the old session process');
    await new Promise((r) => setTimeout(r, 200));
  }
}
