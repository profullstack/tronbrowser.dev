/**
 * Chrome DevTools Protocol over one browser-level WebSocket, with flat target
 * sessions. One socket is all a c0mpute rental offers (its bridge has no
 * /json/list), and it is enough for a local browser too.
 */
import { AgentError } from './errors.js';

// CDP payloads are untyped JSON; every read below is defensive.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type J = any;

export interface CdpTransport {
  send(method: string, params?: Record<string, unknown>, sessionId?: string, timeoutMs?: number): Promise<J>;
  onEvent(fn: (method: string, params: J, sessionId: string | undefined) => void): void;
  onClose(fn: () => void): void;
  close(): void;
}

export interface CdpEndpoint {
  url: string;
  /** First message on the socket (a c0mpute gateway's hello); the answer must start with "ok ". */
  hello?: string;
}

export class Cdp implements CdpTransport {
  #ws: WebSocket;
  #id = 0;
  #pending = new Map<number, { ok: (v: J) => void; fail: (e: Error) => void; method: string; timer: NodeJS.Timeout }>();
  #events: ((m: string, p: J, s: string | undefined) => void)[] = [];
  #closers: (() => void)[] = [];
  #closed = false;

  private constructor(ws: WebSocket) {
    this.#ws = ws;
  }

  static connect(ep: CdpEndpoint, timeoutMs = 35_000): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(ep.url);
      const cdp = new Cdp(ws);
      let ready = false;
      const fail = (why: string) => {
        clearTimeout(timer);
        reject(new AgentError('connect_failed', why));
        try { ws.close(); } catch { /* already closed */ }
      };
      const done = () => {
        ready = true;
        clearTimeout(timer);
        resolve(cdp);
      };
      const timer = setTimeout(() => fail(`the browser did not answer in ${timeoutMs / 1000}s`), timeoutMs);
      ws.onopen = () => (ep.hello ? ws.send(ep.hello) : done());
      ws.onerror = () => fail('could not connect to the browser');
      ws.onclose = (ev) => {
        if (!ready) fail(ev.reason || 'the browser closed the connection');
        cdp.#onClose();
      };
      ws.onmessage = (ev) => {
        const data = typeof ev.data === 'string' ? ev.data : '';
        if (!ready) {
          if (data.startsWith('ok ')) done();
          else fail(`unexpected gateway answer: ${data.slice(0, 80)}`);
          return;
        }
        cdp.#onMessage(data);
      };
    });
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = 30_000): Promise<J> {
    if (this.#closed) return Promise.reject(new AgentError('disconnected', 'the browser connection is closed'));
    const id = ++this.#id;
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        fail(new AgentError('timeout', `${method} did not answer in ${timeoutMs / 1000}s`));
      }, timeoutMs);
      this.#pending.set(id, { ok, fail, method, timer });
      this.#ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  onEvent(fn: (m: string, p: J, s: string | undefined) => void): void {
    this.#events.push(fn);
  }
  onClose(fn: () => void): void {
    this.#closers.push(fn);
  }
  close(): void {
    try { this.#ws.close(); } catch { /* already closed */ }
    this.#onClose();
  }

  #onMessage(data: string): void {
    let m: J;
    try {
      m = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof m.id === 'number') {
      const p = this.#pending.get(m.id);
      if (!p) return;
      this.#pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.fail(new AgentError('cdp_error', `${p.method}: ${m.error.message ?? 'failed'}`));
      else p.ok(m.result ?? {});
    } else if (m.method) {
      for (const fn of this.#events) fn(m.method, m.params ?? {}, m.sessionId);
    }
  }

  #onClose(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const p of this.#pending.values()) {
      clearTimeout(p.timer);
      p.fail(new AgentError('disconnected', 'the browser connection closed'));
    }
    this.#pending.clear();
    for (const fn of this.#closers) fn();
  }
}

/**
 * Turn what a person can paste into an endpoint: a port, an http(s) DevTools
 * origin, a ws(s) URL, or a c0mpute.com/browse link.
 */
export async function resolveEndpoint(input: string, gateway = process.env.C0MPUTE_GATEWAY ?? 'https://gateway.c0mpute.com'): Promise<CdpEndpoint> {
  const s = input.trim();
  const link = /[#&?]b=([A-Za-z0-9_-]+)/.exec(s);
  if (link) {
    let o: J;
    try {
      o = JSON.parse(Buffer.from(link[1]!, 'base64url').toString('utf8'));
    } catch {
      throw new AgentError('usage', 'that c0mpute browse link is not readable');
    }
    if (typeof o.id !== 'string' || typeof o.w !== 'string' || typeof o.a !== 'string') throw new AgentError('usage', 'that c0mpute browse link is incomplete');
    if (o.m === 'view') throw new AgentError('usage', 'that is a watch-only link; driving needs the control link');
    const u = new URL(gateway);
    u.protocol = u.protocol === 'http:' ? 'ws:' : 'wss:';
    u.pathname = '/browse/v1/ws';
    return { url: u.toString(), hello: JSON.stringify({ v: 1, w: o.w, id: o.id, token: o.a }) };
  }
  if (/^wss?:\/\//.test(s)) return { url: s };
  const base = /^\d+$/.test(s) ? `http://127.0.0.1:${s}` : s.replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) throw new AgentError('usage', `not a DevTools endpoint: ${input} (a port, http://host:port, ws://… or a c0mpute browse link)`);
  let v: J;
  try {
    v = await (await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(5000) })).json();
  } catch {
    throw new AgentError('no_session', `nothing answers DevTools at ${base}`);
  }
  if (!v.webSocketDebuggerUrl) throw new AgentError('connect_failed', `${base} has no browser DevTools socket`);
  return { url: v.webSocketDebuggerUrl };
}
