/* eslint-disable @typescript-eslint/no-explicit-any */
import { AgentError } from './errors.js';

const VALUE = new Set(['session', 'cdp', 'profile', 'allowed-domains', 'policy', 'confirm-actions', 'max-output', 'timeout-ms']);
const BOOL = new Set(['json', 'headed', 'headless', 'content-boundaries', 'observe']);

/** Take the session-wide options off a command line, wherever they are. */
export function globals(argv: string[]): { rest: string[]; g: Record<string, any> } {
  const rest: string[] = [];
  const g: Record<string, any> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') { rest.push(...argv.slice(i)); break; }
    const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(a);
    if (m && BOOL.has(m[1]!)) g[m[1]!] = m[2] !== undefined ? m[2] !== 'false' : /^(true|false)$/.test(argv[i + 1] ?? '') ? argv[++i] !== 'false' : true;
    else if (m && VALUE.has(m[1]!)) {
      const v = m[2] ?? argv[++i];
      if (v === undefined) throw new AgentError('usage', `--${m[1]} needs a value`);
      g[m[1]!] = v;
    } else rest.push(a);
  }
  return { rest, g };
}
