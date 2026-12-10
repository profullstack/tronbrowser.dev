import { AgentError } from './errors.js';

/** Split a command line the way a shell would: quotes and backslashes. */
export function splitLine(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let q = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (q) {
      if (ch === q) q = '';
      else if (ch === '\\' && q === '"' && /["\\]/.test(s[i + 1] ?? '')) cur += s[++i];
      else cur += ch;
    } else if (ch === '"' || ch === "'") { q = ch; has = true; }
    else if (ch === '\\' && i + 1 < s.length) { cur += s[++i]; has = true; }
    else if (/\s/.test(ch)) { if (cur || has) out.push(cur); cur = ''; has = false; }
    else cur += ch;
  }
  if (q) throw new AgentError('usage', `unclosed quote in: ${s}`);
  if (cur || has) out.push(cur);
  return out;
}
