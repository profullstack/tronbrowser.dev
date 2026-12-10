/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * The browser an agent drives: tabs, stable element refs, trusted input,
 * network/console capture. Transport-only (CDP): no files, no processes, so it
 * also runs inside a web server (c0mpute's MCP) against a remote browser.
 */
import type { CdpTransport, J } from './cdp.js';
import { AgentError } from './errors.js';
import { ACTIONABLE, CLICKABLES, DESCRIBE, FILE_INPUTS, findExpr, optionExpr, PREPARE_FILL, queryExpr, READ_VALUE, SELECT_NATIVE, SET_VALUE, VITALS_HOOK, WEBMCP_HOOK } from './inpage.js';
import { parseKey, type Key } from './keys.js';

export interface EngineOptions {
  /** The browser is someone else's machine: only http(s) pages, no file paths. */
  remote?: boolean;
  timeoutMs?: number;
  allowedDomains?: string[];
  activeTargetId?: string;
}

export interface RefInfo { ref: string; role: string; name: string; backend: number; frame: string; visible: boolean; value?: string; href?: string; states: string[] }
export interface Handle { objectId: string; session: string; label: string; frameId: string | undefined; child: string | undefined }
export interface NetEntry { id: string; method: string; url: string; type: string; status?: number; mime?: string; failed?: string; start: number; wall: number; end?: number; size?: number; reqHeaders: J; resHeaders?: J; postData?: string; statusText?: string; session: string; requestId: string; routed?: boolean }
export interface Route { pattern: string; abort?: boolean; body?: string; status?: number; contentType?: string; types?: string[] | undefined }
interface Dialog { type: string; message: string; url: string }
interface Frame { id: string; url: string; name: string; parent?: string; session: string }

export class Tab {
  session = '';
  label: string | undefined;
  refs = new Map<string, RefInfo>();
  byNode = new Map<string, string>();
  seq = 0;
  /** OOPIF frame id -> its session. */
  children = new Map<string, string>();
  frame: Frame | undefined;
  console: { type: string; text: string; url?: string; at: number }[] = [];
  errors: { text: string; url?: string; at: number }[] = [];
  net: NetEntry[] = [];
  netSeq = 0;
  inflight = new Set<string>();
  dialog: Dialog | undefined;
  mainFrame = '';
  loading = false;
  lastSnapshot: string | undefined;
  mouse = { x: 0, y: 0 };
  closed = false;
  constructor(readonly id: string, readonly targetId: string, public url: string, public title: string) {}
}

const INTERACTIVE = new Set('button link textbox searchbox checkbox radio combobox listbox option menuitem menuitemcheckbox menuitemradio switch tab slider spinbutton treeitem file clickable colorwell date popupbutton disclosuretriangle scrollbar'.split(' '));
const CONTENT = new Set('heading img image cell gridcell columnheader rowheader listitem article region main navigation alert status dialog alertdialog iframe figure'.split(' '));
const NOISE = new Set('none generic labeltext paragraph inlinetextbox linebreak statictext rootwebarea layouttable layouttablerow layouttablecell ignored presentation'.split(' '));

export interface SnapshotOptions { interactive?: boolean; compact?: boolean; depth?: number; selector?: string; urls?: boolean; all?: boolean; grep?: string }
export interface Snapshot { url: string; title: string; timestamp: string; tab: string; elements: Omit<RefInfo, 'backend' | 'frame'>[]; focusedRef?: string; text: string; note?: string }

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** `*.example.com` covers subdomains and the bare domain is listed on its own. */
export function domainAllowed(url: string, list: string[]): boolean {
  let host: string;
  try {
    const u = new URL(url);
    if (/^(about|data|blob|chrome|devtools|chrome-extension):$/.test(u.protocol)) return true;
    host = u.hostname.toLowerCase();
  } catch {
    return false;
  }
  return list.some((d) => {
    const p = d.trim().toLowerCase();
    return p.startsWith('*.') ? host.endsWith(p.slice(1)) : host === p;
  });
}

function preview(p: J): string {
  const items = (p.properties as J[]).map((x) => (p.subtype === 'array' ? x.value : `${x.name}: ${x.value}`)).join(', ') + (p.overflow ? ', ...' : '');
  return p.subtype === 'array' ? `[${items}]` : `{${items}}`;
}

export function globToRegex(glob: string): RegExp {
  if (glob.length > 2 && glob.startsWith('/') && glob.endsWith('/')) return new RegExp(glob.slice(1, -1));
  const src = glob.split('**').map((p) => p.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '[^/]*')).join('.*');
  return new RegExp(glob.includes('://') || glob.startsWith('*') ? `^${src}$` : src);
}

export class Engine {
  tabs: Tab[] = [];
  active: Tab | undefined;
  opts: Required<Pick<EngineOptions, 'timeoutMs' | 'remote'>> & EngineOptions;
  routes: Route[] = [];
  credentials: { username: string; password: string } | undefined;
  initScripts: { id: string; source: string; ids: Map<string, string> }[] = [];
  har: { since: number } | undefined;
  closed = false;
  /** Overrides to repeat on every tab opened later, by CDP method. */
  #setup = new Map<string, Record<string, unknown>>();
  #tabSeq = 0;
  #initSeq = 0;
  #sessions = new Map<string, Tab>();
  #attaching = new Map<string, Promise<void>>();
  #listeners: ((m: string, p: J, tab: Tab | undefined) => void)[] = [];

  private constructor(readonly cdp: CdpTransport, opts: EngineOptions) {
    this.opts = { timeoutMs: 25_000, remote: false, ...opts };
    cdp.onEvent((m, p, s) => this.#event(m, p, s));
    cdp.onClose(() => { this.closed = true; });
  }

  static async open(cdp: CdpTransport, opts: EngineOptions = {}): Promise<Engine> {
    const e = new Engine(cdp, opts);
    await cdp.send('Target.setDiscoverTargets', { discover: true });
    const { targetInfos } = await cdp.send('Target.getTargets');
    for (const t of targetInfos as J[]) e.#track(t);
    let start = e.tabs.find((t) => t.targetId === opts.activeTargetId) ?? (opts.remote ? e.tabs.find((t) => t.url !== 'about:blank') : e.tabs[0]);
    if (!start) {
      // A remote browser's first blank tab can come up wedged (it never answers
      // Page.*), so a session with only blank tabs gets a fresh one.
      const blanks = [...e.tabs];
      start = await e.newTab('about:blank');
      for (const b of blanks) void cdp.send('Target.closeTarget', { targetId: b.targetId }).catch(() => {});
    }
    await e.activate(start, false);
    return e;
  }

  onEvent(fn: (m: string, p: J, tab: Tab | undefined) => void): () => void {
    this.#listeners.push(fn);
    return () => { this.#listeners = this.#listeners.filter((x) => x !== fn); };
  }

  // ── tabs ────────────────────────────────────────────────────────────────

  #track(t: J): Tab | undefined {
    if (t.type !== 'page' || /^devtools:/.test(t.url)) return undefined;
    const seen = this.tabs.find((x) => x.targetId === t.targetId);
    if (seen) {
      seen.url = t.url;
      seen.title = t.title;
      return seen;
    }
    const tab = new Tab(`t${++this.#tabSeq}`, t.targetId, t.url, t.title);
    this.tabs.push(tab);
    // Under an allowlist a popup must be policed from its first request.
    if (this.opts.allowedDomains) void this.#attach(tab).catch(() => {});
    return tab;
  }

  #attach(tab: Tab): Promise<void> {
    if (tab.session) return Promise.resolve();
    let p = this.#attaching.get(tab.id);
    if (!p) {
      p = (async () => {
        const { sessionId } = await this.cdp.send('Target.attachToTarget', { targetId: tab.targetId, flatten: true });
        this.#sessions.set(sessionId, tab);
        await this.#prepare(sessionId, tab, true);
        const { frameTree } = await this.cdp.send('Page.getFrameTree', {}, sessionId);
        tab.mainFrame = frameTree.frame.id;
        tab.url = frameTree.frame.url;
        tab.session = sessionId;
      })().finally(() => this.#attaching.delete(tab.id));
      this.#attaching.set(tab.id, p);
    }
    return p;
  }

  async #prepare(s: string, tab: Tab, top: boolean): Promise<void> {
    const send = (m: string, p: Record<string, unknown> = {}) => this.cdp.send(m, p, s);
    await Promise.all([send('Page.enable'), send('Runtime.enable'), send('Network.enable', { maxPostDataSize: 65_536 })]);
    if (top) await send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    for (const [m, p] of this.#setup) if (top || !m.startsWith('Emulation.setDeviceMetrics')) await send(m, p).catch(() => {});
    for (const source of [VITALS_HOOK, WEBMCP_HOOK]) await send('Page.addScriptToEvaluateOnNewDocument', { source }).catch(() => {});
    for (const i of this.initScripts) {
      const r = await send('Page.addScriptToEvaluateOnNewDocument', { source: i.source }).catch(() => null);
      if (r) i.ids.set(s, r.identifier);
    }
    await this.#fetch(s);
    await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => {});
    void tab;
  }

  /** Request interception, only while something needs it. */
  async #fetch(s: string): Promise<void> {
    if (this.routes.length || this.opts.allowedDomains || this.credentials) await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }], handleAuthRequests: !!this.credentials }, s);
    else await this.cdp.send('Fetch.disable', {}, s).catch(() => {});
  }
  async refreshFetch(): Promise<void> {
    for (const s of this.#sessions.keys()) await this.#fetch(s).catch(() => {});
  }

  async setup(method: string, params: Record<string, unknown> | null): Promise<void> {
    if (params) this.#setup.set(method, params);
    else this.#setup.delete(method);
    for (const t of this.tabs) if (t.session && params) await this.cdp.send(method, params, t.session);
  }

  async newTab(url: string, label?: string): Promise<Tab> {
    this.checkUrl(url);
    if (label) this.#checkLabel(label);
    const { targetId } = await this.cdp.send('Target.createTarget', { url: 'about:blank' });
    const tab = this.#track({ type: 'page', targetId, url: 'about:blank', title: '' })!;
    tab.label = label;
    await this.#attach(tab);
    if (url !== 'about:blank') {
      this.active = tab;
      await this.goto(url);
    }
    return tab;
  }

  #checkLabel(l: string): void {
    if (!/^[a-z][\w-]*$/i.test(l) || /^t\d+$/.test(l)) throw new AgentError('usage', `tab labels start with a letter and are not like t1: ${l}`);
    if (this.tabs.some((t) => t.label === l)) throw new AgentError('usage', `there is already a tab labelled ${l}`);
  }

  findTab(ref: string): Tab {
    const t = this.tabs.find((x) => x.id === ref || x.label === ref || x.targetId === ref);
    if (!t) throw new AgentError('tab_gone', `no tab ${ref} (open: ${this.tabs.map((x) => x.id).join(', ') || 'none'})`);
    return t;
  }

  async activate(tab: Tab, front = true): Promise<void> {
    await this.#attach(tab);
    this.active = tab;
    if (front) await this.cdp.send('Target.activateTarget', { targetId: tab.targetId }).catch(() => {});
  }

  async closeTab(tab: Tab): Promise<void> {
    await this.cdp.send('Target.closeTarget', { targetId: tab.targetId });
    this.#drop(tab.targetId);
    if (!this.active) {
      const next = this.tabs.at(-1);
      if (next) await this.activate(next);
    }
  }

  #drop(targetId: string): void {
    const tab = this.tabs.find((t) => t.targetId === targetId);
    if (!tab) return;
    tab.closed = true;
    this.tabs = this.tabs.filter((t) => t !== tab);
    for (const [s, t] of this.#sessions) if (t === tab) this.#sessions.delete(s);
    if (this.active === tab) this.active = undefined;
  }

  async tab(): Promise<Tab> {
    if (this.closed) throw new AgentError('disconnected', 'the browser is gone');
    if (!this.active) {
      const t = this.tabs.at(-1);
      if (t) await this.activate(t);
      else await this.activate(await this.newTab('about:blank'));
    }
    return this.active!;
  }

  // ── events ──────────────────────────────────────────────────────────────

  #event(m: string, p: J, s: string | undefined): void {
    const tab = s ? this.#sessions.get(s) : undefined;
    for (const fn of this.#listeners) fn(m, p, tab);
    if (m === 'Target.targetCreated' || m === 'Target.targetInfoChanged') return void this.#track(p.targetInfo);
    if (m === 'Target.targetDestroyed') return this.#drop(p.targetId);
    if (!tab || !s) return;
    if (m === 'Target.attachedToTarget') {
      const child = p.sessionId as string;
      const go = () => this.cdp.send('Runtime.runIfWaitingForDebugger', {}, child).catch(() => {});
      if (p.targetInfo.type !== 'iframe') {
        if (p.waitingForDebugger) void go();
        return;
      }
      this.#sessions.set(child, tab);
      tab.children.set(p.targetInfo.targetId, child);
      void this.#prepare(child, tab, false).catch(() => {}).then(go);
      return;
    }
    if (m === 'Target.detachedFromTarget') {
      this.#sessions.delete(p.sessionId);
      for (const [f, c] of tab.children) if (c === p.sessionId) tab.children.delete(f);
      return;
    }
    switch (m) {
      case 'Page.frameNavigated':
        if (p.frame.parentId || s !== tab.session) {
          if (tab.frame?.id === p.frame.id && tab.frame) tab.frame.url = p.frame.url;
          return;
        }
        tab.url = p.frame.url;
        tab.mainFrame = p.frame.id;
        // Every ref dies with its document. The counter keeps going, so a ref
        // from the old page can never land on an element of the new one.
        tab.refs.clear();
        tab.byNode.clear();
        tab.frame = undefined;
        return;
      case 'Page.navigatedWithinDocument':
        if (p.frameId === tab.mainFrame) tab.url = p.url;
        return;
      case 'Page.frameStartedLoading':
        if (p.frameId === tab.mainFrame) tab.loading = true;
        return;
      case 'Page.frameStoppedLoading':
        if (p.frameId === tab.mainFrame) tab.loading = false;
        return;
      case 'Page.javascriptDialogOpening':
        if (p.type === 'alert' || p.type === 'beforeunload') void this.cdp.send('Page.handleJavaScriptDialog', { accept: true }, s).catch(() => {});
        else tab.dialog = { type: p.type, message: p.message, url: p.url };
        return;
      case 'Page.javascriptDialogClosed':
        tab.dialog = undefined;
        return;
      case 'Runtime.consoleAPICalled': {
        const text = (p.args as J[]).map((a) => (a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : a.unserializableValue ?? (a.preview && a.subtype !== 'error' ? preview(a.preview) : a.description) ?? a.type)).join(' ');
        tab.console.push({ type: p.type, text, url: p.stackTrace?.callFrames?.[0]?.url, at: Date.now() });
        if (tab.console.length > 1000) tab.console.shift();
        return;
      }
      case 'Runtime.exceptionThrown': {
        const d = p.exceptionDetails;
        tab.errors.push({ text: d.exception?.description ?? d.text, url: d.url ? `${d.url}:${d.lineNumber + 1}` : d.url, at: Date.now() });
        if (tab.errors.length > 500) tab.errors.shift();
        return;
      }
      case 'Network.requestWillBeSent': {
        if (p.request.url.startsWith('data:')) return;
        if (p.redirectResponse) this.#netResponse(tab, p.requestId, p.redirectResponse);
        tab.inflight.add(p.requestId);
        tab.net.push({ id: `r${++tab.netSeq}`, requestId: p.requestId, session: s, method: p.request.method, url: p.request.url, type: String(p.type ?? 'other').toLowerCase(), start: p.timestamp, wall: p.wallTime, reqHeaders: p.request.headers, ...(p.request.postData !== undefined ? { postData: p.request.postData } : {}) });
        if (tab.net.length > 2000) tab.net.splice(0, 500);
        return;
      }
      case 'Network.responseReceived':
        return this.#netResponse(tab, p.requestId, p.response, p.type);
      case 'Network.loadingFinished':
      case 'Network.loadingFailed': {
        tab.inflight.delete(p.requestId);
        const e = tab.net.findLast((x) => x.requestId === p.requestId);
        if (e) {
          e.end = p.timestamp;
          if (p.encodedDataLength !== undefined) e.size = p.encodedDataLength;
          if (p.errorText) e.failed = p.blockedReason ? `${p.errorText} (${p.blockedReason})` : p.errorText;
        }
        return;
      }
      case 'Fetch.requestPaused':
        return void this.#paused(p, s).catch(() => {});
      case 'Fetch.authRequired':
        return void this.cdp.send('Fetch.continueWithAuth', { requestId: p.requestId, authChallengeResponse: this.credentials ? { response: 'ProvideCredentials', ...this.credentials } : { response: 'Default' } }, s).catch(() => {});
    }
  }

  #netResponse(tab: Tab, requestId: string, r: J, type?: string): void {
    const e = tab.net.findLast((x) => x.requestId === requestId);
    if (!e) return;
    e.status = r.status;
    e.statusText = r.statusText;
    e.mime = r.mimeType;
    e.resHeaders = r.headers;
    if (type) e.type = type.toLowerCase();
  }

  async #paused(p: J, s: string): Promise<void> {
    const requestId = p.requestId;
    const url: string = p.request.url;
    const deny = () => this.cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, s);
    if (this.opts.allowedDomains && !domainAllowed(url, this.opts.allowedDomains)) return void (await deny());
    const type = String(p.resourceType ?? '').toLowerCase();
    const r = this.routes.findLast((x) => globToRegex(x.pattern).test(url) && (!x.types || x.types.includes(type)));
    if (!r) return void (await this.cdp.send('Fetch.continueRequest', { requestId }, s));
    if (r.abort) return void (await deny());
    const origin = p.request.headers?.Origin ?? p.request.headers?.origin;
    const headers = [{ name: 'content-type', value: r.contentType ?? 'application/json' }];
    if (origin) headers.push({ name: 'access-control-allow-origin', value: origin }, { name: 'access-control-allow-credentials', value: 'true' }, { name: 'access-control-allow-headers', value: p.request.headers?.['Access-Control-Request-Headers'] ?? '*' }, { name: 'access-control-allow-methods', value: 'GET,POST,PUT,PATCH,DELETE,OPTIONS' });
    await this.cdp.send('Fetch.fulfillRequest', { requestId, responseCode: p.request.method === 'OPTIONS' ? 204 : r.status ?? 200, responseHeaders: headers, body: Buffer.from(p.request.method === 'OPTIONS' ? '' : r.body ?? '').toString('base64') }, s);
  }

  // ── pages ───────────────────────────────────────────────────────────────

  checkUrl(url: string): void {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw new AgentError('usage', `not a URL: ${url}`);
    }
    if (url === 'about:blank') return;
    if (this.opts.remote && u.protocol !== 'http:' && u.protocol !== 'https:') throw new AgentError('denied', 'only http and https pages on a remote browser');
    if (u.protocol === 'javascript:') throw new AgentError('denied', 'javascript: URLs are not pages; use eval');
    if (this.opts.allowedDomains && !domainAllowed(url, this.opts.allowedDomains)) throw new AgentError('denied', `${u.hostname || url} is not in the allowed domains`);
  }

  /** Full URL for what a person types: a bare host gets https (http for localhost). */
  normalizeUrl(raw: string): string {
    const s = raw.trim();
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^(about|data|javascript|view-source):/i.test(s)) return s;
    return `${/^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(s) ? 'http' : 'https'}://${s}`;
  }

  async goto(raw: string, wait: string = 'load'): Promise<{ url: string; title: string; warning?: string }> {
    const tab = await this.tab();
    const url = this.normalizeUrl(raw);
    this.checkUrl(url);
    tab.loading = true;
    const nav = await this.cdp.send('Page.navigate', { url }, tab.session, this.opts.timeoutMs + 5000);
    if (nav.errorText && nav.errorText !== 'net::ERR_ABORTED') throw new AgentError('navigation_failed', `could not open ${url}: ${nav.errorText}`);
    if (!nav.loaderId) tab.loading = false;
    const warning = wait === 'none' ? undefined : await this.waitLoad(wait).then(() => undefined, (e: Error) => `${e.message}; the page may be incomplete`);
    return { ...(await this.info()), ...(warning ? { warning } : {}) };
  }

  async info(): Promise<{ url: string; title: string }> {
    const tab = await this.tab();
    if (tab.dialog) return { url: tab.url, title: tab.title };
    const v = await this.evaluate('({ url: location.href, title: document.title })', { top: true }).catch(() => null);
    if (v) {
      tab.url = v.url;
      tab.title = v.title;
    }
    return { url: tab.url, title: tab.title };
  }

  async until<T>(what: string, fn: () => Promise<T | undefined | null | false>, timeoutMs = this.opts.timeoutMs): Promise<T> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const v = await fn().catch((e: unknown) => {
        if (e instanceof AgentError && e.code !== 'cdp_error') throw e;
        return null;
      });
      if (v) return v;
      if (Date.now() >= end) throw new AgentError('timeout', `timed out after ${Math.round(timeoutMs / 100) / 10}s waiting for ${what}`);
      await sleep(100);
    }
  }

  async waitLoad(state: string, timeoutMs = this.opts.timeoutMs): Promise<void> {
    const tab = await this.tab();
    if (state === 'networkidle') {
      let quiet = 0;
      await this.waitLoad('load', timeoutMs);
      await this.until('the network to go quiet', async () => {
        quiet = tab.inflight.size ? 0 : quiet || Date.now();
        return quiet && Date.now() - quiet >= 500;
      }, timeoutMs);
      return;
    }
    if (state !== 'load' && state !== 'domcontentloaded') throw new AgentError('usage', 'load states: load, domcontentloaded, networkidle');
    await this.until(`the page to ${state === 'load' ? 'load' : 'become interactive'}`, async () => {
      if (state === 'load' && tab.loading) return false;
      const r = await this.evaluate('document.readyState', { top: true });
      return state === 'load' ? r === 'complete' : r !== 'loading';
    }, timeoutMs);
  }

  async history(delta: number): Promise<{ url: string; title: string }> {
    const tab = await this.tab();
    const h = await this.cdp.send('Page.getNavigationHistory', {}, tab.session);
    const entry = h.entries[h.currentIndex + delta];
    if (!entry) throw new AgentError('navigation_failed', delta < 0 ? 'there is no page to go back to' : 'there is no page to go forward to');
    await this.cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id }, tab.session);
    await sleep(150);
    await this.waitLoad('load').catch(() => {});
    return this.info();
  }

  async reload(): Promise<{ url: string; title: string }> {
    const tab = await this.tab();
    tab.loading = true;
    await this.cdp.send('Page.reload', {}, tab.session);
    await this.waitLoad('load').catch(() => {});
    return this.info();
  }

  // ── evaluating ──────────────────────────────────────────────────────────

  async #context(tab: Tab): Promise<{ session: string; contextId?: number }> {
    if (!tab.frame) return { session: tab.session };
    if (tab.frame.session !== tab.session) return { session: tab.frame.session };
    const r = await this.cdp.send('Page.createIsolatedWorld', { frameId: tab.frame.id, worldName: 'tron-agent', grantUniveralAccess: true }, tab.session);
    return { session: tab.session, contextId: r.executionContextId };
  }

  /** Evaluate in the current frame. Returns the value (JSON), awaiting promises. */
  async evaluate(expression: string, o: { top?: boolean; handle?: boolean; timeoutMs?: number } = {}): Promise<J> {
    const tab = await this.tab();
    this.#dialogCheck(tab);
    const ctx = o.top ? { session: tab.session } : await this.#context(tab);
    const ms = o.timeoutMs ?? this.opts.timeoutMs;
    const fail = (d: J): void => {
      if (d) throw new AgentError('page_error', (d.exception?.description ?? d.text ?? 'evaluation failed').split('\n').slice(0, 3).join('\n'));
    };
    // REPL mode allows top-level await and redeclaring a const, but hands back
    // a promise unresolved, so wait for that separately.
    let r = await this.cdp.send('Runtime.evaluate', { expression, awaitPromise: true, userGesture: true, replMode: true, ...('contextId' in ctx ? { contextId: ctx.contextId } : {}) }, ctx.session, ms);
    fail(r.exceptionDetails);
    if (r.result.subtype === 'promise') {
      r = await this.cdp.send('Runtime.awaitPromise', { promiseObjectId: r.result.objectId }, ctx.session, ms);
      fail(r.exceptionDetails);
    }
    if (o.handle) return { objectId: r.result.objectId, session: ctx.session };
    if (!r.result.objectId) return r.result.value ?? r.result.unserializableValue;
    return this.call({ objectId: r.result.objectId, session: ctx.session }, 'function () { return this; }');
  }

  #dialogCheck(tab: Tab): void {
    if (tab.dialog) throw new AgentError('dialog_open', `a ${tab.dialog.type} dialog is open: ${JSON.stringify(tab.dialog.message)}. Answer it with: dialog accept [text] | dialog dismiss`);
  }

  async call(h: { objectId: string; session: string }, fn: string, ...args: unknown[]): Promise<J> {
    const r = await this.cdp.send('Runtime.callFunctionOn', { objectId: h.objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true, userGesture: true }, h.session);
    if (r.exceptionDetails) throw new AgentError('page_error', (r.exceptionDetails.exception?.description ?? 'failed').split('\n')[0]!);
    return r.result.value;
  }

  // ── elements ────────────────────────────────────────────────────────────

  async #array(expression: string): Promise<{ objectId: string; session: string }[]> {
    const arr = await this.evaluate(expression, { handle: true });
    if (!arr.objectId) return [];
    const { result } = await this.cdp.send('Runtime.getProperties', { objectId: arr.objectId, ownProperties: true }, arr.session);
    return (result as J[]).filter((x) => /^\d+$/.test(x.name) && x.value?.objectId).map((x) => ({ objectId: x.value.objectId, session: arr.session }));
  }

  async queryAll(target: string): Promise<{ objectId: string; session: string }[]> {
    try {
      return await this.#array(queryExpr(target));
    } catch (e) {
      if (e instanceof AgentError && /SyntaxError|not a valid selector|valid XPath/i.test(e.message)) throw new AgentError('usage', `not a valid selector: ${target}`);
      throw e;
    }
  }

  #frameSession(tab: Tab, frame: string): string | undefined {
    return frame === 'main' ? tab.session : tab.children.get(frame);
  }
  #child(tab: Tab, session: string): string | undefined {
    for (const [f, s] of tab.children) if (s === session) return f;
    return undefined;
  }
  #handle(tab: Tab, o: { objectId: string; session: string }, label: string): Handle {
    return { ...o, label, frameId: tab.frame?.id, child: this.#child(tab, o.session) };
  }

  static isRef(t: string): boolean {
    return /^(@|ref=)?e\d+$/.test(t);
  }

  async #fromRef(tab: Tab, target: string): Promise<Handle> {
    const key = target.replace(/^(@|ref=)/, '');
    const info = tab.refs.get(key);
    if (!info) throw new AgentError('stale_ref', `@${key} is not on this page (it may have changed). Take a new snapshot.`);
    const resolve = async (i: RefInfo): Promise<Handle | undefined> => {
      const session = this.#frameSession(tab, i.frame);
      if (!session) return undefined;
      const r = await this.cdp.send('DOM.resolveNode', { backendNodeId: i.backend }, session).catch(() => null);
      if (!r?.object?.objectId) return undefined;
      const h = { objectId: r.object.objectId as string, session };
      if (!(await this.call(h, 'function () { return this.isConnected; }'))) return undefined;
      return { ...this.#handle(tab, h, `@${key}`), frameId: undefined };
    };
    const h = await resolve(info);
    if (h) return h;
    // Re-rendered: the same role and name, if exactly one is there now.
    if (info.name) {
      const kept = new Set(tab.refs.keys());
      await this.snapshot({ interactive: true, all: true });
      const same = [...tab.refs.values()].filter((r) => !kept.has(r.ref) && r.role === info.role && r.name === info.name);
      if (same.length === 1) {
        const again = await resolve(same[0]!);
        if (again) return again;
      }
    }
    throw new AgentError('stale_ref', `@${key} (${info.role} "${info.name}") is gone from the page. Take a new snapshot.`);
  }

  /** The first element for a ref or selector, waiting for it to appear. */
  async find(target: string, timeoutMs = this.opts.timeoutMs): Promise<Handle> {
    const tab = await this.tab();
    this.#dialogCheck(tab);
    if (Engine.isRef(target)) return this.#fromRef(tab, target);
    const got = await this.until(`an element matching ${target}`, async () => (await this.queryAll(target))[0], timeoutMs).catch((e: AgentError) => {
      throw e.code === 'timeout' ? new AgentError('not_found', `nothing matches ${target}`) : e;
    });
    return this.#handle(tab, got, target);
  }

  /** Elements found by role, text, label, ... */
  async locate(by: string, value: string, o: { name?: string | undefined; exact?: boolean; nth?: number; timeoutMs?: number } = {}): Promise<Handle> {
    const tab = await this.tab();
    const expr = by === 'text' ? queryExpr(`text=${o.exact ? `"${value}"` : value}`) : by === 'css' ? queryExpr(value) : findExpr(by, value, o.name, !!o.exact);
    const label = `${by} ${JSON.stringify(value)}${o.name ? ` named ${JSON.stringify(o.name)}` : ''}`;
    const got = await this.until(label, async () => (await this.#array(expr)).at(o.nth ?? 0), o.timeoutMs).catch((e: AgentError) => {
      throw e.code === 'timeout' ? new AgentError('not_found', `nothing found by ${label}`) : e;
    });
    return this.#handle(tab, got, label);
  }

  /** Where an element's frame sits in the tab, for input events sent to the top session. */
  async #offset(h: Handle): Promise<{ x: number; y: number }> {
    const tab = await this.tab();
    let x = 0;
    let y = 0;
    // Same-process iframes: climb frameElement from the element's own window.
    const inner = await this.call(h, `function () { let x = 0, y = 0, w = this.ownerDocument.defaultView; try { while (w && w !== w.parent && w.frameElement) { const f = w.frameElement, r = f.getBoundingClientRect(), s = w.parent.getComputedStyle(f); x += r.left + parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft); y += r.top + parseFloat(s.borderTopWidth) + parseFloat(s.paddingTop); w = w.parent; } } catch (e) {} return { x, y }; }`);
    x += inner.x;
    y += inner.y;
    let child = h.child;
    for (let i = 0; child && i < 6; i++) {
      let up: string | undefined;
      let owner: J = null;
      for (const s of [tab.session, ...tab.children.values()]) {
        if (s === tab.children.get(child)) continue;
        owner = await this.cdp.send('DOM.getFrameOwner', { frameId: child }, s).catch(() => null);
        if (owner) {
          up = s;
          break;
        }
      }
      if (!owner || !up) break;
      const obj = await this.cdp.send('DOM.resolveNode', { backendNodeId: owner.backendNodeId }, up);
      const r = await this.call({ objectId: obj.object.objectId, session: up }, `function () { this.scrollIntoView({ block: 'center', behavior: 'instant' }); const r = this.getBoundingClientRect(), s = getComputedStyle(this); return { x: r.left + parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft), y: r.top + parseFloat(s.borderTopWidth) + parseFloat(s.paddingTop) }; }`);
      x += r.x;
      y += r.y;
      child = this.#child(tab, up);
    }
    return { x, y };
  }

  /** Wait until an element can take a click, and say where to click. */
  async point(h: Handle, force = false): Promise<{ x: number; y: number }> {
    let last: J;
    const end = Date.now() + Math.min(this.opts.timeoutMs, 8000);
    for (;;) {
      last = await this.call(h, ACTIONABLE);
      if (last.ok) break;
      if (force && last.code === 'covered') {
        last = await this.call(h, 'function () { const r = this.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }');
        break;
      }
      if (last.code === 'detached' || Date.now() > end) break;
      await sleep(120);
    }
    if (last.code) {
      const why: Record<string, string> = { detached: 'is no longer on the page', not_visible: 'is not visible', disabled: 'is disabled', covered: `is covered by ${last.by} (close what is in front, or use --force)` };
      throw new AgentError(last.code === 'detached' ? 'stale_ref' : last.code, `${h.label} ${why[last.code] ?? last.code}`);
    }
    const o = await this.#offset(h);
    return { x: last.x + o.x, y: last.y + o.y };
  }

  // ── input ───────────────────────────────────────────────────────────────

  /** Input can block forever behind a dialog it opened, so stop waiting when one opens. */
  async input(method: string, params: Record<string, unknown>, session?: string): Promise<void> {
    const tab = await this.tab();
    this.#dialogCheck(tab);
    let poll: NodeJS.Timeout | undefined;
    const opened = new Promise<void>((r) => { poll = setInterval(() => tab.dialog && r(), 50); });
    try {
      await Promise.race([this.cdp.send(method, params, session ?? tab.session), opened]);
    } finally {
      clearInterval(poll);
    }
  }

  async mouse(type: 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel', x: number, y: number, o: Record<string, unknown> = {}): Promise<void> {
    const tab = await this.tab();
    tab.mouse = { x, y };
    await this.input('Input.dispatchMouseEvent', { type, x, y, ...o });
  }

  async clickAt(x: number, y: number, o: { button?: string | undefined; count?: number; modifiers?: number } = {}): Promise<void> {
    const button = o.button ?? 'left';
    const modifiers = o.modifiers ?? 0;
    const buttons = ({ left: 1, right: 2, middle: 4, back: 8, forward: 16 } as Record<string, number>)[button];
    if (!buttons) throw new AgentError('usage', `unknown mouse button ${button}`);
    await this.mouse('mouseMoved', x, y, { modifiers });
    for (let clickCount = 1; clickCount <= (o.count ?? 1); clickCount++) {
      await this.mouse('mousePressed', x, y, { button, buttons, clickCount, modifiers });
      if ((await this.tab()).dialog) return;
      await this.mouse('mouseReleased', x, y, { button, buttons: 0, clickCount, modifiers });
    }
  }

  async key(k: Key, kind: 'press' | 'down' | 'up' = 'press', session?: string): Promise<void> {
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: k.modifiers };
    if (kind !== 'up') await this.input('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...base, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}), ...(k.commands ? { commands: k.commands } : {}) }, session);
    if (kind !== 'down' && !(await this.tab()).dialog) await this.input('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, session);
  }

  async typeText(text: string, session?: string): Promise<void> {
    for (const ch of text) {
      if (ch === '\n') await this.key(parseKey('Enter'), 'press', session);
      else if (ch === '\t') await this.key(parseKey('Tab'), 'press', session);
      else if (/^[\x20-\x7e]$/.test(ch)) await this.key(parseKey(ch), 'press', session);
      else await this.input('Input.insertText', { text: ch }, session);
    }
  }

  #refuse(h: Handle, r: J): never {
    const why: Record<string, string> = { not_editable: 'is not a text field', disabled: 'is disabled', read_only: 'is read-only', detached: 'is no longer on the page', option_not_found: `has no option ${JSON.stringify(r.miss)}`, not_multiple: 'takes one option' };
    throw new AgentError(r.code === 'detached' ? 'stale_ref' : r.code, `${h.label} ${why[r.code] ?? r.code}${r.why ? ` (${r.why})` : ''}${r.seen?.length ? ` (it has: ${r.seen.join(' | ')})` : ''}`);
  }

  async fill(h: Handle, text: string, clear = true): Promise<{ warning?: string }> {
    await this.point(h).catch((e: AgentError) => {
      if (e.code !== 'covered') throw e;
    });
    const r = await this.call(h, PREPARE_FILL, clear);
    if (!r.ok) this.#refuse(h, r);
    if (r.direct || (clear && text === '')) {
      const set = await this.call(h, SET_VALUE, text);
      return set.ok ? {} : { warning: `the field refused that value (it holds ${JSON.stringify(set.value)})` };
    }
    if (!clear) await this.typeText(text, h.session);
    else {
      await this.input('Input.insertText', { text }, h.session);
      let now: string = await this.call(h, READ_VALUE);
      const same = () => now.replace(/\r\n/g, '\n').trim() === text.replace(/\r\n/g, '\n').trim();
      if (!same() && now === '' && r.field) {
        await this.call(h, SET_VALUE, text);
        now = await this.call(h, READ_VALUE);
      }
      await this.call(h, `function () { this.dispatchEvent(new Event('change', { bubbles: true })); }`);
      if (!same()) return { warning: r.secret ? 'the field did not keep the whole value' : `the field holds ${JSON.stringify(now.slice(0, 200))}` };
    }
    return {};
  }

  async select(h: Handle, values: string[]): Promise<string[]> {
    const r = await this.call(h, SELECT_NATIVE, values);
    if (!r.custom) {
      if (!r.ok) this.#refuse(h, r);
      return r.chosen;
    }
    // Custom dropdowns open on a real mousedown and filter on real keys.
    const p = await this.point(h);
    await this.clickAt(p.x, p.y);
    const typeable = await this.call(h, `function () { const i = this.tagName === 'INPUT' && !/checkbox|radio|button|submit/.test(this.type) && !this.readOnly; if (i) { this.focus(); this.select(); } return i; }`);
    if (typeable) await this.input('Input.insertText', { text: values[0] ?? '' }, h.session);
    let seen: string[] = [];
    const hit = await this.until('the option', async () => {
      const o = await this.evaluate(optionExpr(values[0] ?? ''), { top: true });
      if (!o.ok) seen = o.seen;
      return o.ok && o;
    }, 5000).catch(() => {
      throw new AgentError('option_not_found', `no option ${JSON.stringify(values[0])} in ${h.label}${seen.length ? ` (it has: ${seen.join(' | ')})` : ''}`);
    });
    await this.clickAt(hit.x, hit.y);
    return [hit.chosen];
  }

  /** Let the page react to an action, and say what changed. */
  async settle(before: { url: string; tabs: number }): Promise<Record<string, unknown>> {
    await sleep(120);
    const tab = await this.tab();
    if (!tab.dialog && tab.loading) await this.waitLoad('domcontentloaded', 8000).catch(() => {});
    const out: Record<string, unknown> = {};
    if (tab.dialog) out.dialog = tab.dialog;
    else {
      const i = await this.info();
      if (i.url !== before.url) Object.assign(out, i);
    }
    // A popup takes the foreground, and Chromium stops drawing the tab behind it.
    if (this.tabs.length > before.tabs) await this.cdp.send('Target.activateTarget', { targetId: tab.targetId }).catch(() => {});
    if (this.tabs.length > before.tabs) out.newTab = this.tabs.slice(before.tabs).map((t) => `${t.id} ${t.url}`).join(', ');
    return out;
  }
  async before(): Promise<{ url: string; tabs: number }> {
    return { url: (await this.tab()).url, tabs: this.tabs.length };
  }

  // ── frames ──────────────────────────────────────────────────────────────

  async frames(): Promise<Frame[]> {
    const tab = await this.tab();
    const out: Frame[] = [];
    const walk = (n: J, session: string) => {
      if (!out.some((f) => f.id === n.frame.id)) out.push({ id: n.frame.id, url: n.frame.url + (n.frame.urlFragment ?? ''), name: n.frame.name ?? '', parent: n.frame.parentId, session });
      for (const c of n.childFrames ?? []) if (!tab.children.has(c.frame.id)) walk(c, session);
    };
    for (const s of [tab.session, ...tab.children.values()]) {
      const r = await this.cdp.send('Page.getFrameTree', {}, s).catch(() => null);
      if (r) walk(r.frameTree, s);
    }
    return out;
  }

  async setFrame(target: string): Promise<Frame | undefined> {
    const tab = await this.tab();
    if (target === 'main' || target === 'top') {
      tab.frame = undefined;
      return undefined;
    }
    const frames = await this.frames();
    let f = frames.find((x) => x.parent && (x.name === target || x.url === target || x.id === target));
    if (!f) {
      const h = await this.find(target);
      const d = await this.cdp.send('DOM.describeNode', { objectId: h.objectId }, h.session);
      f = frames.find((x) => x.id === d.node.frameId && d.node.nodeName === 'IFRAME');
      f ??= frames.find((x) => x.id === d.node.frameId && x.parent);
    }
    if (!f) throw new AgentError('not_found', `${target} is not a frame (frames: ${frames.filter((x) => x.parent).map((x) => x.name || x.url).join(', ') || 'none'})`);
    tab.frame = f;
    return f;
  }

  // ── snapshots ───────────────────────────────────────────────────────────

  #ref(tab: Tab, frame: string, backend: number, i: Omit<RefInfo, 'ref' | 'backend' | 'frame'>): string {
    const key = `${frame}:${backend}`;
    let ref = tab.byNode.get(key);
    if (!ref) {
      ref = `e${++tab.seq}`;
      tab.byNode.set(key, ref);
    }
    tab.refs.set(ref, { ref, backend, frame, ...i });
    return ref;
  }

  async #backends(session: string, expression: string): Promise<{ backend: number; name: string }[]> {
    const r = await this.cdp.send('Runtime.evaluate', { expression, objectGroup: 'tron-snap' }, session).catch(() => null);
    if (!r?.result?.objectId) return [];
    const { result } = await this.cdp.send('Runtime.getProperties', { objectId: r.result.objectId, ownProperties: true }, session);
    const out: { backend: number; name: string }[] = [];
    await Promise.all((result as J[]).filter((x) => /^\d+$/.test(x.name) && x.value?.objectId).map(async (x, i) => {
      const [d, name] = await Promise.all([this.cdp.send('DOM.describeNode', { objectId: x.value.objectId }, session), this.call({ objectId: x.value.objectId, session }, DESCRIBE)]);
      out[i] = { backend: d.node.backendNodeId, name };
    }));
    void this.cdp.send('Runtime.releaseObjectGroup', { objectGroup: 'tron-snap' }, session).catch(() => {});
    return out.filter(Boolean);
  }

  async snapshot(o: SnapshotOptions = {}): Promise<Snapshot> {
    const tab = await this.tab();
    this.#dialogCheck(tab);
    const { url, title } = await this.info();
    const lines: { depth: number; text: string; keep: boolean; interactive: boolean }[] = [];
    const elements: Snapshot['elements'] = [];
    let focused: string | undefined;
    let note: string | undefined;
    const scope = o.selector ? new Set(await this.#scope(o.selector)) : undefined;

    const render = async (session: string, frameId: string | undefined, base: number, level: number): Promise<void> => {
      const frame = this.#child(tab, session) ?? 'main';
      const { nodes } = await this.cdp.send('Accessibility.getFullAXTree', frameId ? { frameId } : {}, session);
      const [files, clicks] = !frameId ? await Promise.all([this.#backends(session, FILE_INPUTS), this.#backends(session, CLICKABLES)]) : [[], []];
      const fileBy = new Map(files.map((f) => [f.backend, f.name]));
      const clickBy = new Map(clicks.map((c) => [c.backend, c.name]));
      const by = new Map<string, J>((nodes as J[]).map((n) => [n.nodeId, n]));
      const iframes: Promise<void>[] = [];
      const emit = (n: J, role: string, name: string, depth: number) => {
        const props: Record<string, any> = {};
        for (const p of n.properties ?? []) props[p.name] = p.value?.value;
        const states: string[] = [];
        if (role === 'heading' && props.level) states.push(`level=${props.level}`);
        for (const k of ['checked', 'pressed']) if (props[k] !== undefined) states.push(props[k] === 'mixed' ? `${k}=mixed` : String(props[k]) === 'true' ? k : `not ${k}`);
        if (props.expanded !== undefined) states.push(props.expanded ? 'expanded' : 'collapsed');
        for (const k of ['selected', 'disabled', 'required', 'readonly']) if (props[k] === true) states.push(k);
        if (props.invalid && props.invalid !== 'false') states.push('invalid');
        const interactive = INTERACTIVE.has(role) || (props.editable && props.editable !== 'inherit');
        const value = n.value?.value !== undefined && n.value.value !== '' && interactive ? String(n.value.value) : undefined;
        const href = role === 'link' && typeof props.url === 'string' ? props.url : undefined;
        const refable = n.backendDOMNodeId && (interactive || CONTENT.has(role)) && (interactive || name);
        let text = `${role}${name ? ` ${JSON.stringify(name.length > 160 ? `${name.slice(0, 159)}…` : name)}` : ''}`;
        if (refable) {
          const info = { role, name, visible: true, states, ...(value !== undefined ? { value } : {}), ...(href ? { href } : {}) };
          const ref = this.#ref(tab, frame, n.backendDOMNodeId, info);
          text = `@${ref} ${text}`;
          elements.push({ ref: `@${ref}`, ...info });
          if (props.focused) focused = `@${ref}`;
        }
        if (states.length) text += ` [${states.join(', ')}]`;
        if (value !== undefined && value !== name) text += ` = ${JSON.stringify(value.slice(0, 200))}`;
        if (href && (o.urls || !o.interactive)) text += ` -> ${href}`;
        lines.push({ depth, text, keep: !!refable, interactive: !!interactive });
      };
      const seen = new Set<string>();
      const walk = async (n: J, depth: number, inScope: boolean, parentName: string): Promise<void> => {
        if (seen.has(n.nodeId)) return;
        seen.add(n.nodeId);
        let role = String(n.role?.value ?? '').toLowerCase();
        let name = String(n.name?.value ?? '').replace(/\s+/g, ' ').trim();
        const b = n.backendDOMNodeId;
        inScope ||= !!b && !!scope?.has(`${frame}:${b}`);
        if (b && fileBy.has(b)) {
          role = 'file';
          name = fileBy.get(b) || name;
          fileBy.delete(b);
          n.ignored = false;
        } else if (b && clickBy.has(b)) {
          name = clickBy.get(b) || name;
          role = 'clickable';
          clickBy.delete(b);
          n.ignored = false;
        }
        let next = depth;
        const show = inScope || !scope;
        if (!n.ignored && show) {
          if (role === 'statictext' || role === 'text') {
            if (name && !parentName.includes(name)) lines.push({ depth, text: `text ${JSON.stringify(name.length > 300 ? `${name.slice(0, 299)}…` : name)}`, keep: true, interactive: false });
          } else if (role && !NOISE.has(role)) {
            emit(n, role, name, depth);
            next = depth + 1;
            parentName = name || parentName;
          }
        }
        if (role === 'iframe' && b && show && level < 4) {
          const d = await this.cdp.send('DOM.describeNode', { backendNodeId: b }, session).catch(() => null);
          const id = d?.node?.frameId as string | undefined;
          const sub = id ? tab.children.get(id) : undefined;
          const child = sub ? render(sub, undefined, next, level + 1) : id ? render(session, id, next, level + 1) : undefined;
          if (child) await child.catch(() => {});
          return;
        }
        // An option list inside a closed <select> is noise: the value says which.
        if (/^(date|datetime|inputtime|colorwell|time)$/.test(role)) return;
        if (role === 'option' || (role === 'combobox' && (n.childIds?.length ?? 0) > 0 && n.childIds.every((c: string) => /^(menulistpopup|listbox)$/i.test(by.get(c)?.role?.value ?? '')))) return;
        for (const c of n.childIds ?? []) {
          const k = by.get(c);
          if (k) await walk(k, next, inScope, parentName);
        }
      };
      let top = (nodes as J[])[0];
      if (!o.all && !scope && level === 0) {
        const modals = (nodes as J[]).filter((n) => !n.ignored && /^(dialog|alertdialog)$/.test(n.role?.value ?? '') && n.properties?.some((p: J) => p.name === 'modal' && p.value?.value === true) && n.childIds?.length);
        if (modals.length) {
          top = modals.at(-1);
          note = 'a modal dialog is open, so only its content is listed (--all shows the page behind it)';
        }
      }
      if (top) await walk(top, base, false, '');
      if (!scope && !note) for (const [backend, name] of fileBy) emit({ backendDOMNodeId: backend, properties: [] }, 'file', name, base);
      await Promise.all(iframes);
    };
    const f = tab.frame;
    if (f) await render(f.session, f.session === tab.session ? f.id : undefined, 0, 1);
    else await render(tab.session, undefined, 0, 0);

    let shown = lines;
    if (o.interactive) shown = lines.filter((l) => l.interactive).map((l) => ({ ...l, depth: 0 }));
    else if (o.compact) shown = lines.filter((l) => l.keep);
    if (o.depth !== undefined) shown = shown.filter((l) => l.depth <= o.depth!);
    if (o.grep) {
      const re = new RegExp(o.grep, 'i');
      shown = shown.filter((l) => re.test(l.text)).map((l) => ({ ...l, depth: 0 }));
    }
    const min = shown.reduce((m, l) => Math.min(m, l.depth), Infinity);
    const body = shown.map((l) => '  '.repeat(Math.min(l.depth - min, 20)) + l.text).join('\n');
    const els = o.interactive ? elements.filter((e) => INTERACTIVE.has(e.role)) : elements;
    return { url, title, tab: tab.id, timestamp: new Date().toISOString(), elements: els, ...(focused ? { focusedRef: focused } : {}), text: body || (o.grep ? '(no match)' : o.interactive ? '(nothing interactive)' : '(empty page)'), ...(note ? { note } : {}) };
  }

  async #scope(selector: string): Promise<string[]> {
    const tab = await this.tab();
    const els = Engine.isRef(selector) ? [await this.find(selector)] : await this.queryAll(selector);
    if (!els.length) throw new AgentError('not_found', `nothing matches ${selector}`);
    return Promise.all(els.map(async (e) => `${this.#child(tab, e.session) ?? 'main'}:${(await this.cdp.send('DOM.describeNode', { objectId: e.objectId }, e.session)).node.backendNodeId}`));
  }

  async box(h: Handle): Promise<{ x: number; y: number; width: number; height: number }> {
    const r = await this.call(h, 'function () { const r = this.getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; }');
    const o = await this.#offset(h);
    return { x: r.x + o.x, y: r.y + o.y, width: r.width, height: r.height };
  }

  async screenshot(o: { full?: boolean; selector?: string; annotate?: boolean; format?: 'png' | 'jpeg' | 'webp'; quality?: number } = {}): Promise<{ data: string; format: string; legend?: string[] }> {
    const tab = await this.tab();
    this.#dialogCheck(tab);
    const format = o.format ?? 'png';
    await this.cdp.send('Target.activateTarget', { targetId: tab.targetId }).catch(() => {});
    let clip: J;
    if (o.selector) {
      const h = await this.find(o.selector);
      await this.call(h, `function () { this.scrollIntoView({ block: 'center', behavior: 'instant' }); }`);
      const b = await this.box(h);
      const s = await this.evaluate('({ x: scrollX, y: scrollY })', { top: true });
      if (!b.width || !b.height) throw new AgentError('not_visible', `${o.selector} has no size`);
      clip = { x: b.x + s.x, y: b.y + s.y, width: b.width, height: b.height, scale: 1 };
    } else if (o.full) {
      const m = await this.cdp.send('Page.getLayoutMetrics', {}, tab.session);
      // Past 16384 px Chromium's compositor repeats the top of the page.
      clip = { x: 0, y: 0, width: m.cssContentSize.width, height: Math.min(m.cssContentSize.height, 16_384), scale: 1 };
    }
    let legend: string[] | undefined;
    if (o.annotate) {
      const snap = await this.snapshot({ interactive: true });
      const marks: J[] = [];
      for (const e of snap.elements.slice(0, 150)) {
        const h = await this.#fromRef(tab, e.ref).catch(() => null);
        const b = h && (await this.box(h).catch(() => null));
        if (b && b.width && b.height) marks.push({ n: e.ref.slice(2), ...b });
      }
      legend = snap.elements.map((e) => `[${e.ref.slice(2)}] ${e.ref} ${e.role} ${JSON.stringify(e.name)}`);
      await this.evaluate(`(() => { const d = document.createElement('div'); d.id = '__tron_marks'; d.setAttribute('aria-hidden', 'true'); d.style.cssText = 'position:absolute;left:0;top:0;z-index:2147483647;pointer-events:none'; for (const m of ${JSON.stringify(marks)}) { const b = document.createElement('div'); b.style.cssText = 'position:absolute;box-sizing:border-box;border:2px solid #e11d48;left:' + (m.x + scrollX) + 'px;top:' + (m.y + scrollY) + 'px;width:' + m.width + 'px;height:' + m.height + 'px'; const t = document.createElement('span'); t.textContent = m.n; t.style.cssText = 'position:absolute;left:-2px;top:-2px;background:#e11d48;color:#fff;font:bold 11px/14px monospace;padding:0 3px'; b.append(t); d.append(b); } document.documentElement.append(d); })()`, { top: true });
    }
    try {
      const r = await this.cdp.send('Page.captureScreenshot', { format, ...(format !== 'png' ? { quality: o.quality ?? 80 } : {}), ...(clip ? { clip, captureBeyondViewport: true } : {}) }, tab.session, 45_000);
      return { data: r.data, format, ...(legend ? { legend } : {}) };
    } finally {
      if (o.annotate) await this.evaluate(`document.getElementById('__tron_marks')?.remove()`, { top: true }).catch(() => {});
    }
  }

  async send(method: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<J> {
    return this.cdp.send(method, params, (await this.tab()).session, timeoutMs);
  }

  async addInitScript(source: string): Promise<string> {
    const i = { id: `i${++this.#initSeq}`, source, ids: new Map<string, string>() };
    this.initScripts.push(i);
    for (const s of this.#sessions.keys()) i.ids.set(s, (await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source }, s)).identifier);
    return i.id;
  }
  async removeInitScript(id: string): Promise<void> {
    const i = this.initScripts.find((x) => x.id === id);
    if (!i) throw new AgentError('not_found', `no init script ${id}`);
    this.initScripts = this.initScripts.filter((x) => x !== i);
    for (const [s, identifier] of i.ids) await this.cdp.send('Page.removeScriptToEvaluateOnNewDocument', { identifier }, s).catch(() => {});
  }
}
