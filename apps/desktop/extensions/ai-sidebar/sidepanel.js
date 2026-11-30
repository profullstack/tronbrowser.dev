import { PROVIDERS, chatStream, effectiveConfig, DEFAULT_PROVIDER } from './providers.js';
import { renderMarkdown } from './markdown.js';
import { storageGet } from './net.js';
import { PIT_SOCKS_PORT } from './pit-proxy.js';
import { scallionView } from './scallion.js';

const el = (id) => document.getElementById(id);

// Show the loaded extension version (so it's obvious which build is running).
try {
  const v = chrome.runtime.getManifest().version;
  const vEl = document.getElementById('ext-version');
  if (vEl) vEl.textContent = `TronBrowser extension v${v}`;
} catch (_) { /* manifest unavailable */ }
const messagesEl = el('messages');
const inputEl = el('input');
const sendBtn = el('send');
const providerEl = el('provider');
const setupEl = el('setup');

/** Conversation history sent to the model. */
const history = [];
let config = null;

async function loadConfig() {
  const { aiConfig } = await storageGet('aiConfig');
  // c0mpute is on by default: with nothing saved (or a saved provider missing
  // its key) the sidebar runs on c0mpute's free tier, no key needed.
  config = effectiveConfig(aiConfig);
  const onDefault = config.provider === DEFAULT_PROVIDER && !config.apiKey;
  setupEl.classList.toggle('hidden', !onDefault);
  sendBtn.disabled = false;
  providerEl.textContent = `${PROVIDERS[config.provider]?.label || config.provider} · ${config.model}${onDefault ? ' · free tier' : ''}`;
  return true;
}

function scrollDown() { messagesEl.scrollTop = messagesEl.scrollHeight; }

// User messages are plain text (no markdown rendering of user input).
function addUserMessage(text) {
  const div = document.createElement('div');
  div.className = 'msg user';
  div.textContent = text;
  messagesEl.appendChild(div);
  scrollDown();
  return div;
}

// Assistant messages render markdown -> HTML and carry a "Copy markdown" button.
// Returns a handle: update(rawMarkdown) re-renders; finish() reveals actions.
function addAssistantMessage() {
  const div = document.createElement('div');
  div.className = 'msg assistant';
  const body = document.createElement('div');
  body.className = 'md';
  const actions = document.createElement('div');
  actions.className = 'actions hidden';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'copy-md';
  copy.textContent = 'Copy markdown';
  actions.appendChild(copy);
  div.append(body, actions);
  messagesEl.appendChild(div);
  scrollDown();

  let raw = '';
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(raw);
      copy.textContent = 'Copied ✓';
      setTimeout(() => { copy.textContent = 'Copy markdown'; }, 1400);
    } catch {
      copy.textContent = 'Copy failed';
      setTimeout(() => { copy.textContent = 'Copy markdown'; }, 1400);
    }
  });

  return {
    el: div,
    update(text) { raw = text; body.innerHTML = renderMarkdown(text); scrollDown(); },
    finish() { if (raw.trim()) actions.classList.remove('hidden'); },
    error(msg) { div.className = 'msg error'; body.textContent = `Error: ${msg}`; },
  };
}

async function pageContext() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) return '';
    return `Current page: ${tab.title || ''} <${tab.url || ''}>`;
  } catch {
    return '';
  }
}

async function send(text) {
  if (!(await loadConfig())) return;

  const messages = [...history];
  if (el('use-page').checked) {
    const ctx = await pageContext();
    if (ctx) messages.unshift({ role: 'system', content: `You are TronBrowser's AI assistant. ${ctx}` });
  }
  messages.push({ role: 'user', content: text });
  history.push({ role: 'user', content: text });

  addUserMessage(text);
  const out = addAssistantMessage();
  sendBtn.disabled = true;

  try {
    let acc = '';
    const full = await chatStream(config, messages, (delta) => {
      acc += delta;
      out.update(acc);
    });
    out.update(full || acc);
    out.finish();
    history.push({ role: 'assistant', content: full });
  } catch (err) {
    out.error(err.message);
  } finally {
    sendBtn.disabled = false;
  }
}

el('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = inputEl.value.trim();
  if (!text) return;
  inputEl.value = '';
  send(text);
});

inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    el('composer').requestSubmit();
  }
});

el('chat').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('chat.html') }));
el('media').addEventListener('click', () => chrome.tabs.create({ url: chrome.runtime.getURL('media.html') }));
el('settings').addEventListener('click', () => chrome.runtime.openOptionsPage());
el('open-options').addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
chrome.storage.onChanged.addListener((changes) => { if (changes.aiConfig) loadConfig(); });

// If the new-tab page (AI mode) queued a question, ask it on open.
async function consumePendingQuery() {
  const { pendingAiQuery } = await storageGet('pendingAiQuery');
  if (pendingAiQuery && pendingAiQuery.text) {
    await chrome.storage.local.remove('pendingAiQuery');
    if (await loadConfig()) send(pendingAiQuery.text);
    else setupEl.classList.remove('hidden');
  }
}

// --- Tor toggle ----------------------------------------------------------
// Flips the live session through Tor (background uses chrome.proxy). Convenience
// routing, not Tor-Browser-grade — see docs/tor-onion-mode.md.
const torBtn = el('tor');
const torStatusEl = el('tor-status');
const torProgressEl = el('tor-progress');
const torProgressBar = el('tor-progress-bar');

function showNetStatus(kind, html) {
  torStatusEl.className = 'tor-status ' + kind;
  torStatusEl.innerHTML = html;
}
function hideNetStatus() {
  torStatusEl.className = 'tor-status hidden';
  torStatusEl.textContent = '';
}
function showTorProgress(pct) {
  torProgressEl.classList.remove('hidden');
  torProgressBar.style.width = Math.max(0, Math.min(100, pct)) + '%';
}
function hideTorProgress() {
  torProgressEl.classList.add('hidden');
  torProgressBar.style.width = '0%';
}

// Live bootstrap progress pushed from the background while connecting.
chrome.runtime.onMessage.addListener((m) => {
  if (m && m.type === 'tor-progress') {
    showTorProgress(m.pct);
    showNetStatus('', `Connecting through Tor… ${Math.round(m.pct)}%`);
  }
});
function setTorButton(on) {
  torBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  torBtn.textContent = on ? '🧅 Tor ON' : '🧅 Tor';
}
// IPs come from check.torproject.org; still strip to IP chars before injecting.
function safeIp(ip) { return String(ip || '?').replace(/[^0-9a-fA-F.:]/g, ''); }

async function refreshTorState() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'tor-status' });
    setTorButton(!!(res && res.enabled));
  } catch (_) { /* background may be asleep */ }
}

// Heads-up shown before the FIRST time Tor is turned on: enabling it here
// reroutes EVERY tab in this profile — including already-signed-in ones — which
// links anonymous browsing to your real identity via cookies/trackers. Resolves
// true to proceed. Dismissible ("Don't show this again" → torWarnAck).
const torWarnDlg = el('tor-warn');

// Two faces of the same dialog: 'gate' (before enabling Tor) offers
// Cancel / Continue & connect + the "don't show again" opt-out; 'info' (the ?
// button) is a pure explainer with a single Got it button.
function setTorWarnMode(mode) {
  const info = mode === 'info';
  el('tor-warn-ok').hidden = info;
  el('tor-warn-ack').hidden = info;
  el('tor-warn-cancel').textContent = info ? 'Got it' : 'Cancel';
}

function confirmTorWarning() {
  return new Promise((resolve) => {
    storageGet('torWarnAck').then(({ torWarnAck }) => {
      if (torWarnAck) { resolve(true); return; }
      setTorWarnMode('gate');
      const hide = el('tor-warn-hide');
      hide.checked = false;
      const onClose = () => {
        torWarnDlg.removeEventListener('close', onClose);
        const ok = torWarnDlg.returnValue === 'ok';
        if (ok && hide.checked) chrome.storage.local.set({ torWarnAck: true }).catch(() => {});
        resolve(ok);
      };
      torWarnDlg.addEventListener('close', onClose);
      torWarnDlg.returnValue = '';
      torWarnDlg.showModal();
    }).catch(() => resolve(true)); // storage unavailable → don't block the toggle
  });
}

async function toggleTor() {
  const turningOn = torBtn.getAttribute('aria-pressed') !== 'true';
  if (turningOn && !(await confirmTorWarning())) return;
  torBtn.classList.add('busy');
  torBtn.disabled = true;
  if (turningOn) {
    showNetStatus('', 'Connecting through Tor… (the first run can take up to a minute)');
    showTorProgress(0);
  }
  try {
    const res = await chrome.runtime.sendMessage({ type: 'tor-set', on: turningOn });
    const torBrowserNote =
      'Not Tor-Browser-grade — for real anonymity use ' +
      '<a href="https://www.torproject.org/" target="_blank" rel="noreferrer">Tor Browser</a>.';
    if (!turningOn) {
      setTorButton(false);
      hideNetStatus();
    } else if (res && res.enabled && res.check && res.check.ok && res.check.isTor) {
      setTorButton(true);
      showNetStatus('ok', `Connected via Tor · exit IP <code>${safeIp(res.check.ip)}</code>. ${torBrowserNote}`);
    } else if (res && res.enabled) {
      // Tor started and we're routing through it; the exit-IP probe just didn't
      // confirm in time (a fresh circuit can be slow). Stay ON, don't alarm.
      setTorButton(true);
      showNetStatus('ok', `Tor is on — routing this session through Tor. ${torBrowserNote}`);
    } else {
      // Background couldn't route. Explain why, in plain language.
      setTorButton(false);
      const err = res && res.started && res.started.error;
      if (err === 'tor-starting') {
        showNetStatus('', 'Tor is still connecting — the first run downloads the Tor network and can take a minute or two. Click 🧅 again in a few seconds; it’ll finish in the background.');
      } else if (err === 'tor-not-installed') {
        showNetStatus('warn', 'Tor isn’t installed yet. Run <code>tron tor</code> once (it installs Tor automatically), then try again.');
      } else if (err === 'unreachable') {
        showNetStatus('warn', 'Couldn’t reach the Tor helper. Restart TronBrowser and try again, or run <code>tron tor</code>.');
      } else {
        showNetStatus('warn', 'Tor couldn’t start. See <code>~/.tronbrowser/tor-helper.log</code> for the reason.');
      }
    }
  } catch (e) {
    setTorButton(false);
    showNetStatus('warn', 'Could not toggle Tor: ' + ((e && e.message) || e));
  } finally {
    hideTorProgress();
    torBtn.classList.remove('busy');
    torBtn.disabled = false;
    refreshPitState(); // turning Tor on takes the pit down
    refreshScallionState(); // and Scallion
  }
}

torBtn.addEventListener('click', toggleTor);

// --- Pit toggle ----------------------------------------------------------
// Resolves Moshpit names (.eggs, .moshpit, …) in this session only — the
// background points a PAC at the helper's local resolver for hosts the system
// resolver has no answer for. Nothing on the machine changes and no root is
// needed; for every app on the box, `moshcode dns enable` is still the answer.
const pitBtn = el('pit');
function setPitButton(on) {
  pitBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
  pitBtn.textContent = on ? '🤘 Pit ON' : '🤘 Pit';
}
// The probe name comes from the helper; still strip to hostname chars before injecting.
function safeHost(h) { return String(h || '?').replace(/[^0-9a-zA-Z.-]/g, ''); }

async function refreshPitState() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'pit-status' });
    setPitButton(!!(res && res.enabled));
  } catch (_) { /* background may be asleep */ }
}

async function togglePit() {
  const turningOn = pitBtn.getAttribute('aria-pressed') !== 'true';
  pitBtn.classList.add('busy');
  pitBtn.disabled = true;
  if (turningOn) showNetStatus('', 'Starting the pit resolver…');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'pit-set', on: turningOn });
    // What https:// on a pit name will do here. The helper trusts each name's
    // certificate on first use when the registry publishes a matching pin, but
    // only where it can write the browser's trust store (Linux + certutil).
    const trust = res && res.trust;
    const httpsTip = !trust
      ? ''
      : trust.available
        ? '<code>https://</code> on a pit name is trusted per name on first use, when the registry publishes its pin.'
        : trust.why === 'flatpak-engine'
          ? 'This TronBrowser is running the Flatpak Chromium, which ignores per-name trust, so <code>https://</code> on a pit name will warn. Run <code>tron upgrade</code> to get TronBrowser’s own engine, then relaunch.'
        : trust.why === 'windows-root-setup'
          ? 'On Windows, registry-signed HTTPS needs the optional <code>tronbrowser.cmd --setup-pit-https</code> setup. It asks before adding a persistent root CA for all apps in your Windows account. Per-name self-signed certificates are not automatically trusted.'
        : trust.why === 'no-certutil'
          ? '<code>https://</code> on a pit name will warn until <code>certutil</code> is installed (Debian/Ubuntu: <code>libnss3-tools</code>, Fedora: <code>nss-tools</code>, Arch: <code>nss</code>).'
          : '<code>https://</code> on a pit name will warn on this platform; run <code>moshcode dns enable</code> for the certificate.';
    const tip = `W3BS Net names take priority; Moshpit is the backfill. Other clearnet names stay direct. ${httpsTip}`;
    if (!turningOn) {
      setPitButton(false);
      hideNetStatus();
    } else if (res && res.enabled && res.check && res.check.ok) {
      setPitButton(true);
      showNetStatus('ok', `Pit is on — Moshpit names resolve in this session (<code>${safeHost(res.check.name)}</code> → <code>${safeIp(res.check.ip)}</code>). ${tip}`);
    } else if (res && res.enabled) {
      // The resolver is up but the Moshpit DoH endpoint didn't answer the probe
      // (offline, or slow). Stay ON — names resolve as soon as it is reachable.
      setPitButton(true);
      showNetStatus('ok', `Pit is on, but the Moshpit resolver didn’t answer yet — names resolve once <code>dns.moshcode.sh</code> is reachable. ${tip}`);
    } else {
      setPitButton(false);
      const err = res && res.error;
      if (err === 'tor-on') {
        showNetStatus('warn', 'Turn 🧅 Tor off first — Moshpit names can’t resolve through Tor, and checking them would leak lookups outside it.');
      } else if (err === 'scallion-on') {
        showNetStatus('warn', 'Turn 🌱 Scallion off first: it holds the whole proxy, and checking pit names would leak lookups outside it.');
      } else if (err === 'unreachable') {
        showNetStatus('warn', 'Couldn’t reach the TronBrowser helper. Restart through the TronBrowser launcher. On Windows, use the complete ZIP and install Python 3.9+; loading only the extension cannot start the helper. On Linux/macOS, run <code>tron upgrade</code> if needed.');
      } else if (err === 'pit-port-busy') {
        showNetStatus('warn', `Port ${PIT_SOCKS_PORT} on this machine is taken by another program, so the pit resolver couldn’t start.`);
      } else if (err === 'helper-stale') {
        showNetStatus('warn', 'TronBrowser’s helper is still the older version, which has no pit resolver. It is normally replaced a few seconds after launch — try 🤘 Pit again; if it keeps failing, quit TronBrowser completely and relaunch it.');
      } else {
        showNetStatus('warn', `The pit resolver couldn’t start (${safeHost(err || 'pit-failed')}). See <code>~/.tronbrowser/tor-helper.log</code> for the reason.`);
      }
    }
  } catch (e) {
    setPitButton(false);
    showNetStatus('warn', 'Could not toggle the pit: ' + ((e && e.message) || e));
  } finally {
    pitBtn.classList.remove('busy');
    pitBtn.disabled = false;
  }
}

pitBtn.addEventListener('click', togglePit);

// --- Scallion toggle -----------------------------------------------------
// c0mpute's relay network. Off by default and only switchable when the helper
// says the Scallion client is actually ready (it is not, today); otherwise a
// click shows the plain status. Install and details live in Settings.
const scallionBtn = el('scallion');
function escHtml(s) {
  const d = document.createElement('div');
  d.textContent = String(s ?? '');
  return d.innerHTML;
}
function setScallionButton(view) {
  scallionBtn.setAttribute('aria-pressed', view.on ? 'true' : 'false');
  scallionBtn.setAttribute('aria-disabled', view.canToggle ? 'false' : 'true');
  scallionBtn.textContent = view.on ? '🌱 Scallion ON' : '🌱 Scallion';
  scallionBtn.title = `Scallion (c0mpute network, experimental): ${view.title}`;
}
function showScallionView(view, prefix = '') {
  const kind = view.on ? 'ok' : view.state === 'ready' ? '' : 'warn';
  showNetStatus(kind, `${prefix}<strong>Scallion:</strong> ${escHtml(view.title)}. ${escHtml(view.detail)} `
    + '<a href="#" id="scallion-settings">Scallion settings</a>');
  el('scallion-settings')?.addEventListener('click', (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); });
}
async function scallionState() {
  try {
    const res = await chrome.runtime.sendMessage({ type: 'scallion-status' });
    return scallionView(res && res.status, !!(res && res.enabled));
  } catch (_) {
    return scallionView({ error: 'unreachable' });
  }
}
async function refreshScallionState() {
  setScallionButton(await scallionState());
}

const SCALLION_ERRORS = {
  'tor-on': 'Turn 🧅 Tor off first: Tor and Scallion each take over the whole proxy.',
  'verify-failed': 'Traffic did not get through the Scallion client, so TronBrowser switched back to normal browsing.',
  'socks-unreachable': 'The doctor named a Scallion SOCKS client, but nothing answers on it.',
};

async function toggleScallion() {
  const view = await scallionState();
  setScallionButton(view);
  if (!view.canToggle) { showScallionView(view); return; }
  const turningOn = !view.on;
  scallionBtn.classList.add('busy');
  scallionBtn.disabled = true;
  if (turningOn) showNetStatus('', 'Checking the Scallion client…');
  try {
    const res = await chrome.runtime.sendMessage({ type: 'scallion-set', on: turningOn });
    const after = await scallionState();
    setScallionButton(after);
    if (!turningOn) hideNetStatus();
    else if (res && res.enabled) showScallionView(after);
    else showScallionView(after, SCALLION_ERRORS[res && res.error] ? `${escHtml(SCALLION_ERRORS[res.error])} ` : '');
  } catch (e) {
    showNetStatus('warn', 'Could not toggle Scallion: ' + escHtml((e && e.message) || e));
  } finally {
    scallionBtn.classList.remove('busy');
    scallionBtn.disabled = false;
    refreshTorState();
    refreshPitState();
  }
}
scallionBtn.addEventListener('click', toggleScallion);

// The ? next to the Tor button opens the same explainer on demand (info mode —
// never enables Tor, whatever button closes it).
el('tor-info').addEventListener('click', () => {
  setTorWarnMode('info');
  torWarnDlg.returnValue = '';
  torWarnDlg.showModal();
});

(async () => { await loadConfig(); await consumePendingQuery(); await refreshTorState(); await refreshPitState(); await refreshScallionState(); })();
