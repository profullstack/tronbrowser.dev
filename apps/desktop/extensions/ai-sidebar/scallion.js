// Scallion (c0mpute network): what the Scallion setting shows and installs.
//
// Scallion is c0mpute's onion-style relay network. `c0mpute scallion doctor`
// still says ready:false (no independent review), but the CLI ships an
// EXPERIMENTAL loopback SOCKS5 client (`c0mpute scallion start`). The setting
// is off by default and fails closed: when switched on, the launcher's helper
// (tron-tor-helper, /scallion/*) starts that client and clears routing only
// after a real three-hop circuit opens through it (or, later, when the doctor
// says ready:true and names a loopback `socks`). The extension then routes the
// way the Tor toggle does (chrome.proxy SOCKS5 + the WebRTC guard), verifies,
// and reverts on failure.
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

/** What a refused 'scallion-set' means, for Settings and the sidebar. */
export const SCALLION_ERRORS = {
  'tor-on': 'Turn 🧅 Tor off first: Tor and Scallion each take over the whole proxy.',
  'verify-failed': 'Traffic did not get through the Scallion client, so TronBrowser switched back to normal browsing.',
  'socks-unreachable': 'The doctor named a Scallion SOCKS client, but nothing answers on it.',
  'no-path': 'The Scallion client started but found no working three-hop path (few relays carry traffic yet), so TronBrowser stayed on normal browsing. Try again in a minute.',
  'client-exited': 'The c0mpute Scallion client exited right after starting; see ~/.tronbrowser/tor/scallion-client.log. TronBrowser stayed on normal browsing.',
  'port-in-use': 'Something else is already listening on the Scallion client port (127.0.0.1:9111). TronBrowser stayed on normal browsing.',
};

/** The sentence for a refusal: known errors in words, else the raw code. */
export function scallionErrorText(error) {
  if (!error) return '';
  return SCALLION_ERRORS[error] || `Scallion did not start (${error}); TronBrowser stayed on normal browsing.`;
}

function blockersOf(status) {
  const list = status && status.doctor && Array.isArray(status.doctor.blockers) ? status.doctor.blockers : [];
  return list.filter((b) => typeof b === 'string');
}

/**
 * What the UI says for a helper status + the extension's own routing flag.
 * Returns { state, title, detail, blockers, canInstall, canToggle, on }.
 * state: 'unreachable' | 'stale' | 'not-installed' | 'installing' | 'unknown'
 *      | 'not-ready' | 'experimental' | 'ready' | 'on'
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
    return { ...base, state: 'on', on: true, canToggle: true,
      title: status.experimental ? 'On: routed through Scallion (experimental client)' : 'On: routed through Scallion',
      detail: `TronBrowser traffic goes through the Scallion SOCKS client at ${status.socks}, over a three-hop circuit of c0mpute relays. Scallion is experimental and unreviewed; this is not anonymity.` };
  }
  if (!status.doctor) {
    return { ...base, state: 'unknown', title: `Installed (${version})`,
      detail: `Its Scallion doctor did not answer${status.error ? ` (${status.error})` : ''}; this CLI may predate Scallion. TronBrowser traffic is NOT going through Scallion.` };
  }
  if (!status.ready && status.client && status.client.available) {
    return { ...base, state: 'experimental', canToggle: true, blockers: blockersOf(status),
      title: `Installed (${version}). Experimental Scallion client available`,
      detail: 'Switching on starts c0mpute\'s experimental Scallion SOCKS client on 127.0.0.1 and routes TronBrowser through a three-hop circuit, only once one actually opens. Unreviewed; this is not anonymity (the doctor\'s caveats are listed). Off: TronBrowser traffic is NOT going through Scallion.' };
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
