// Extension security scanner — the publish gate. Ports the heuristic engine
// from ugig.net's skill scanner (BuiltInScanner + CompositeScanner + optional
// SecureClaw enrichment) and tunes the GATE for browser extensions.
//
// Why tuned: the raw skill ruleset flags things every extension legitimately
// does (fetch, globalThis, atob/btoa, base64, hex escapes — ubiquitous in
// bundled crypto like @noble). So we surface high/medium as *advisory* and
// only BLOCK on `critical` (pipe-to-shell, `rm -rf /`, `.ssh/`, bundled native
// binaries) plus a couple of extension-specific criticals. A listing goes
// green (publishable) iff there are no critical findings.
import { createHash } from 'node:crypto';
import { unzipSync, strFromU8 } from 'fflate';
import { artifactToZip } from './crx.js';

export type Severity = 'low' | 'medium' | 'high' | 'critical';
export type ScanStatus = 'clean' | 'suspicious' | 'malicious';

export interface ScanFinding {
  rule: string;
  severity: Severity;
  detail: string;
  file?: string;
}

export interface ExtensionScanResult {
  status: ScanStatus;
  /** true = safe to publish (no critical findings) */
  green: boolean;
  fileHash: string;
  findings: ScanFinding[];
  countsBySeverity: Record<Severity, number>;
  scannerVersion: string;
}

export const SCANNER_VERSION = 'tron-ext-scanner-0.1.0';

const DANGEROUS_PATTERNS: { pattern: RegExp; rule: string; severity: Severity; detail: string }[] = [
  // ── Critical (BLOCK) ──
  { pattern: /curl\s+.*\|\s*(ba)?sh/i, rule: 'pipe-to-shell', severity: 'critical', detail: 'Pipe-to-shell (curl) in bundled code' },
  { pattern: /wget\s+.*\|\s*(ba)?sh/i, rule: 'wget-pipe-to-shell', severity: 'critical', detail: 'Pipe-to-shell (wget) in bundled code' },
  { pattern: /rm\s+-rf\s+\//i, rule: 'destructive-rm', severity: 'critical', detail: 'Destructive `rm -rf /` in bundled code' },
  { pattern: /\.ssh\/(id_|authorized_keys|known_hosts)/i, rule: 'ssh-key-access', severity: 'critical', detail: 'SSH key path reference' },
  // ── High (advisory) ──
  { pattern: /\beval\s*\(/, rule: 'eval', severity: 'high', detail: 'Use of eval()' },
  { pattern: /new\s+Function\s*\(/, rule: 'function-constructor', severity: 'high', detail: 'Function constructor (dynamic code)' },
  { pattern: /chrome\.debugger|browser\.debugger/i, rule: 'debugger-api', severity: 'high', detail: 'Uses the debugger API' },
  { pattern: /nativeMessaging/i, rule: 'native-messaging', severity: 'high', detail: 'Native messaging (talks to a native host)' },
  // ── Medium (advisory) ──
  { pattern: /chrome\.cookies|browser\.cookies/i, rule: 'cookies-api', severity: 'medium', detail: 'Reads/writes cookies' },
  { pattern: /document\.cookie/i, rule: 'document-cookie', severity: 'medium', detail: 'Accesses document.cookie' },
  { pattern: /webRequest|declarativeNetRequest/i, rule: 'network-interception', severity: 'medium', detail: 'Intercepts network requests' },
];

// Native binaries have no business inside an MV3 extension bundle.
const BLOCKED_EXT = new Set(['.exe', '.dll', '.so', '.dylib', '.bat', '.cmd', '.ps1', '.sh', '.com', '.scr', '.node']);
const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.ts', '.json', '.html', '.htm', '.css', '.txt', '.md', '.wasm']);

function extname(name: string): string {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i).toLowerCase() : '';
}

/** Scan the already-unzipped files of an extension bundle. */
export function scanFiles(files: Record<string, Uint8Array>): Omit<ExtensionScanResult, 'fileHash'> {
  const findings: ScanFinding[] = [];
  for (const [name, bytes] of Object.entries(files)) {
    const ext = extname(name);
    if (BLOCKED_EXT.has(ext)) {
      findings.push({ rule: 'bundled-binary', severity: 'critical', detail: `Native binary in bundle (${ext})`, file: name });
      continue;
    }
    // Scan text-like files (skip huge assets); .wasm flagged as advisory, not read.
    if (ext === '.wasm') {
      findings.push({ rule: 'wasm-module', severity: 'medium', detail: 'Bundled WebAssembly module', file: name });
      continue;
    }
    if (!TEXT_EXT.has(ext) || bytes.length > 8 * 1024 * 1024) continue;
    const content = strFromU8(bytes);
    for (const { pattern, rule, severity, detail } of DANGEROUS_PATTERNS) {
      if (pattern.test(content)) findings.push({ rule, severity, detail, file: name });
    }
  }
  return summarize(findings);
}

/** Extra findings derived from the manifest's requested permissions. */
export function scanPermissions(permissions: string[]): ScanFinding[] {
  const out: ScanFinding[] = [];
  const set = new Set(permissions);
  if (set.has('<all_urls>') || permissions.some((p) => p === '*://*/*' || p === 'http://*/*' || p === 'https://*/*')) {
    out.push({ rule: 'broad-host-access', severity: 'high', detail: 'Requests access to all sites (<all_urls>)' });
  }
  for (const p of ['debugger', 'nativeMessaging', 'proxy', 'management']) {
    if (set.has(p)) out.push({ rule: `perm-${p}`, severity: 'high', detail: `Requests the "${p}" permission` });
  }
  for (const p of ['cookies', 'history', 'webRequest', 'declarativeNetRequest', 'tabs', 'scripting', 'downloads', 'clipboardRead']) {
    if (set.has(p)) out.push({ rule: `perm-${p}`, severity: 'medium', detail: `Requests the "${p}" permission` });
  }
  return out;
}

function summarize(findings: ScanFinding[]): Omit<ExtensionScanResult, 'fileHash'> {
  const counts: Record<Severity, number> = { low: 0, medium: 0, high: 0, critical: 0 };
  for (const f of findings) counts[f.severity]++;
  const status: ScanStatus = counts.critical > 0 ? 'malicious' : counts.high > 0 ? 'suspicious' : 'clean';
  return {
    status,
    green: counts.critical === 0, // publishable iff nothing critical
    findings,
    countsBySeverity: counts,
    scannerVersion: SCANNER_VERSION,
  };
}

/** Scan a published bundle — a .crx or a bare .zip: unzip, scan code + permissions, verdict. */
export function scanArtifact(buf: Uint8Array, permissions: string[] = []): ExtensionScanResult {
  const fileHash = createHash('sha256').update(buf).digest('hex');
  const files = unzipSync(artifactToZip(buf), { filter: (f) => !f.name.endsWith('/') });
  const base = scanFiles(files);
  const permFindings = scanPermissions(permissions);
  const merged = [...base.findings, ...permFindings];
  return { ...summarize(merged), fileHash };
}

/** @deprecated use {@link scanArtifact} — kept so .crx callers read naturally. */
export function scanCrx(buf: Uint8Array, permissions: string[] = []): ExtensionScanResult {
  return scanArtifact(buf, permissions);
}

/* ---------- the public security report ----------
   Until 2026-12-04 the badge showed `score: green ? 100 : 40` next to the
   worst advisory severity, so an extension that passed the gate with one
   advisory finding read "high 100/100": a perfect score and an alarm at once.
   The report below is one story: a safety score that every finding lowers, the
   worst severity, the counts and the findings themselves. */

/** What one finding costs the safety score. */
const SCORE_COST: Record<Severity, number> = { critical: 60, high: 15, medium: 5, low: 1 };
/** A blocked (critical) bundle never scores above this, however little else it does. */
export const BLOCKED_SCORE_CAP = 39;
const SEVERITIES: Severity[] = ['critical', 'high', 'medium', 'low'];

/** 0..100, higher is safer: 100 minus a cost per finding; any critical caps it at 39. */
export function safetyScore(counts: Record<Severity, number>): number {
  let score = 100;
  for (const sev of SEVERITIES) score -= (counts[sev] || 0) * SCORE_COST[sev];
  if ((counts.critical || 0) > 0) score = Math.min(score, BLOCKED_SCORE_CAP);
  return Math.max(0, Math.min(100, score));
}

export interface ScanReport {
  /** 0..100, higher is safer. */
  score: number;
  /** The worst finding's severity, or "clean" when there is none. */
  severity: Severity | 'clean';
  /** No critical finding: the publish gate passed. */
  green: boolean;
  counts: Record<Severity, number>;
  /** Worst first. */
  findings: ScanFinding[];
}

/** The report for a stored list of findings (tolerates junk rows from older scans). */
export function scanReport(raw: unknown): ScanReport {
  const findings: ScanFinding[] = [];
  for (const f of Array.isArray(raw) ? raw : []) {
    if (!f || typeof f !== 'object') continue;
    const x = f as Record<string, unknown>;
    if (typeof x.rule !== 'string' || !SEVERITIES.includes(x.severity as Severity)) continue;
    findings.push({
      rule: x.rule,
      severity: x.severity as Severity,
      detail: typeof x.detail === 'string' ? x.detail : x.rule,
      ...(typeof x.file === 'string' ? { file: x.file } : {}),
    });
  }
  findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  const counts: Record<Severity, number> = { low: 0, medium: 0, high: 0, critical: 0 };
  for (const f of findings) counts[f.severity]++;
  const severity = SEVERITIES.find((sev) => counts[sev] > 0) ?? 'clean';
  return { score: safetyScore(counts), severity, green: counts.critical === 0, counts, findings };
}

/** What a requested permission lets an extension do, in plain words, and how much it matters. */
const PERMISSION_NOTES: Record<string, { risk: Severity; note: string }> = {
  '<all_urls>': { risk: 'high', note: 'Can read and change every website you visit.' },
  debugger: { risk: 'high', note: 'Can attach the browser debugger to any tab and read or change everything in it.' },
  nativeMessaging: { risk: 'high', note: 'Can talk to a program installed on your computer, outside the browser.' },
  proxy: { risk: 'high', note: 'Can route your browsing through a proxy it chooses.' },
  management: { risk: 'high', note: 'Can see, disable or remove your other extensions.' },
  userScripts: { risk: 'high', note: 'Can run scripts written after install (by you or by the extension) inside pages.' },
  cookies: { risk: 'medium', note: 'Can read and set cookies, including login sessions, on sites it has access to.' },
  history: { risk: 'medium', note: 'Can read your browsing history.' },
  webRequest: { risk: 'medium', note: 'Can watch the network requests pages make.' },
  declarativeNetRequest: { risk: 'medium', note: 'Can block or redirect network requests with rules.' },
  tabs: { risk: 'medium', note: 'Can see the address and title of your open tabs.' },
  scripting: { risk: 'medium', note: 'Can inject its code into pages it has access to.' },
  downloads: { risk: 'medium', note: 'Can start and manage downloads.' },
  clipboardRead: { risk: 'medium', note: 'Can read what you copied.' },
  activeTab: { risk: 'low', note: 'Can act on the tab you are looking at, only after you click the extension.' },
  storage: { risk: 'low', note: 'Keeps its own settings in the browser.' },
  alarms: { risk: 'low', note: 'Can wake itself up on a timer.' },
  notifications: { risk: 'low', note: 'Can show desktop notifications.' },
  contextMenus: { risk: 'low', note: 'Adds items to the right-click menu.' },
  sidePanel: { risk: 'low', note: 'Shows a panel beside the page.' },
  offscreen: { risk: 'low', note: 'Runs a hidden page of its own for background work.' },
  identity: { risk: 'medium', note: 'Can start a sign-in flow and get an account token.' },
  bookmarks: { risk: 'medium', note: 'Can read and change your bookmarks.' },
  clipboardWrite: { risk: 'low', note: 'Can put text on your clipboard.' },
  unlimitedStorage: { risk: 'low', note: 'Can store more than the usual 10 MB of its own data.' },
};

export interface PermissionNote {
  permission: string;
  risk: Severity;
  note: string;
}

/** One line per requested permission, riskiest first. A host pattern is described as site access. */
export function explainPermissions(permissions: string[]): PermissionNote[] {
  const out = permissions.map((p): PermissionNote => {
    const known = PERMISSION_NOTES[p];
    if (known) return { permission: p, ...known };
    if (p === '*://*/*' || p === 'http://*/*' || p === 'https://*/*') return { permission: p, risk: 'high', note: 'Can read and change every website you visit.' };
    if (p.includes('://')) return { permission: p, risk: 'medium', note: 'Can read and change pages on this site only.' };
    return { permission: p, risk: 'low', note: 'A browser feature with no special access to your pages.' };
  });
  return out.sort((a, b) => SEVERITIES.indexOf(a.risk) - SEVERITIES.indexOf(b.risk));
}
