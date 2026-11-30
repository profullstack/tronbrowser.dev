// Scallion (c0mpute network): what the Scallion setting shows and installs.
//
// Scallion is c0mpute's onion-style relay network. Its client cannot carry
// browser traffic yet: `c0mpute scallion doctor` says ready:false and there is
// no local SOCKS client. So the setting is off by default and fails closed: the
// launcher's helper (tron-tor-helper, /scallion/*) clears routing only when the
// doctor says ready:true AND names a loopback `socks` endpoint, and the
// extension then routes through it the way the Tor toggle does (chrome.proxy
// SOCKS5 + the WebRTC guard), verifies, and reverts on failure.
// Experimental and unreviewed; never described as anonymity. Pure functions.
// See docs/scallion.md.

/** Where the background confirms traffic still flows once the proxy is set. */
export const SCALLION_CHECK_URL = 'https://my.ip.pit.world/?format=json';

/** The one-liner the Install button runs through the helper (CLI only, no worker service). */
export const SCALLION_INSTALL_COMMAND =
  'curl -fsSL https://c0mpute.com/install.sh | sh -s -- --minimal --no-start --no-exec';

/** {host, port} for a loopback SOCKS endpoint "127.0.0.1:PORT", else null. */
export function parseLoopbackSocks(value) {
  if (typeof value !== 'string') return null;
  const m = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/.exec(value.trim());
  if (!m) return null;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: m[1] === '[::1]' ? '::1' : m[1], port };
}

/** chrome.proxy.settings value for the Scallion route (same shape as Tor's). */
export function scallionProxyConfig(socks) {
  const s = typeof socks === 'string' ? parseLoopbackSocks(socks) : socks;
  if (!s || !s.host || !Number.isInteger(s.port)) throw new Error(`bad scallion socks: ${socks}`);
  return {
    mode: 'fixed_servers',
    rules: {
      // SOCKS5: Chromium resolves names at the proxy, so lookups go through it.
      singleProxy: { scheme: 'socks5', host: s.host, port: s.port },
      bypassList: ['localhost', '127.0.0.1', '[::1]'],
    },
  };
}

function blockersOf(status) {
  const list = status && status.doctor && Array.isArray(status.doctor.blockers) ? status.doctor.blockers : [];
  return list.filter((b) => typeof b === 'string');
}

/**
 * What the UI says for a helper status + the extension's own routing flag.
 * Returns { state, title, detail, blockers, canInstall, canToggle, on }.
 * state: 'unreachable' | 'stale' | 'not-installed' | 'installing' | 'unknown'
 *      | 'not-ready' | 'ready' | 'on'
 */
export function scallionView(status, enabled = false) {
  const base = { blockers: [], canInstall: false, canToggle: false, on: false, detail: '' };
  if (!status || status.error === 'unreachable') {
    return { ...base, state: 'unreachable', title: 'TronBrowser helper not running',
      detail: 'Scallion needs the launcher helper. Start TronBrowser through the launcher (or run tron upgrade). TronBrowser traffic is NOT going through Scallion.' };
  }
  if (status.error === 'helper-stale' || status.error === 'not-found') {
    return { ...base, state: 'stale', title: 'Helper is out of date',
      detail: 'The running helper predates Scallion. Quit TronBrowser completely and relaunch it. TronBrowser traffic is NOT going through Scallion.' };
  }
  if (status.install && status.install.running) {
    return { ...base, state: 'installing', title: 'Installing the c0mpute CLI…',
      detail: 'This can take a minute.' };
  }
  if (!status.installed) {
    return { ...base, state: 'not-installed', title: 'Not installed', canInstall: true,
      detail: 'Scallion needs the c0mpute CLI. Install adds the CLI only (no worker service, nothing runs in the background). TronBrowser traffic is NOT going through Scallion.' };
  }
  const version = status.version ? `c0mpute v${status.version}` : 'c0mpute';
  if (enabled && status.routing && status.ready) {
    return { ...base, state: 'on', on: true, canToggle: true, title: 'On: routed through Scallion',
      detail: `TronBrowser traffic goes through the Scallion SOCKS client at ${status.socks}. Scallion is experimental and unreviewed; this is not anonymity.` };
  }
  if (!status.doctor) {
    return { ...base, state: 'unknown', title: `Installed (${version})`,
      detail: `Its Scallion doctor did not answer${status.error ? ` (${status.error})` : ''}; this CLI may predate Scallion. TronBrowser traffic is NOT going through Scallion.` };
  }
  if (!status.ready) {
    const blockers = blockersOf(status);
    const why = status.doctor.ready === true && !status.socks
      ? 'the doctor reports ready but no local Scallion SOCKS client is running'
      : blockers.length ? blockers.join('; ') : 'the doctor reports not ready';
    return { ...base, state: 'not-ready', blockers, title: `Installed (${version}). Scallion client not ready`,
      detail: `Scallion client not ready: ${why}. TronBrowser traffic is NOT going through Scallion.` };
  }
  return { ...base, state: 'ready', canToggle: true, title: `Installed (${version}). Scallion client ready`,
    detail: `A Scallion SOCKS client is up at ${status.socks}. Off: TronBrowser traffic is NOT going through Scallion. Scallion is experimental and unreviewed.` };
}
