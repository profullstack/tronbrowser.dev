// Settings page: the Scallion (c0mpute network) section. Everything goes
// through the background, which talks to the launcher's helper. See scallion.js
// for the states and docs/scallion.md for the contract.
import { SCALLION_INSTALL_COMMAND, scallionView } from './scallion.js';

const el = (id) => document.getElementById(id);
const ERRORS = {
  'tor-on': 'Turn 🧅 Tor off first: Tor and Scallion each take over the whole proxy.',
  'verify-failed': 'Traffic did not get through the Scallion client, so TronBrowser switched back to normal browsing.',
  'socks-unreachable': 'The doctor named a Scallion SOCKS client, but nothing answers on it.',
};

function render(res, note = '') {
  const status = res && res.status;
  const view = scallionView(status, !!(res && res.enabled));
  const title = el('sclTitle');
  title.textContent = view.title;
  title.className = 'scl-title ' + (view.on ? 'on' : view.state === 'ready' ? '' : 'warn');
  el('sclDetail').textContent = (note ? note + ' ' : '') + view.detail;

  const list = el('sclBlockers');
  list.replaceChildren(...view.blockers.map((b) => {
    const li = document.createElement('li');
    li.textContent = b;
    return li;
  }));
  list.hidden = !view.blockers.length;

  const toggle = el('sclToggle');
  toggle.checked = view.on;
  toggle.disabled = !view.canToggle;

  el('sclInstall').hidden = !view.canInstall;
  el('sclInstallHint').hidden = !view.canInstall;

  const tail = status && status.install && Array.isArray(status.install.tail) ? status.install.tail : [];
  const pre = el('sclTail');
  pre.textContent = tail.join('\n');
  pre.hidden = !tail.length;
}

async function refresh(note) {
  try {
    render(await chrome.runtime.sendMessage({ type: 'scallion-status' }), note);
  } catch (_) {
    render({ status: { error: 'unreachable' } }, note);
  }
}

el('sclInstallCmd').textContent = SCALLION_INSTALL_COMMAND;

el('sclRefresh').addEventListener('click', () => refresh());

el('sclInstall').addEventListener('click', async () => {
  const btn = el('sclInstall');
  btn.disabled = true;
  el('sclTitle').textContent = 'Installing the c0mpute CLI…';
  el('sclDetail').textContent = 'This can take a minute.';
  try {
    const res = await chrome.runtime.sendMessage({ type: 'scallion-install' });
    const failed = res && res.status && res.status.install && res.status.install.error;
    render(res, failed ? `Install did not finish (${failed}).` : '');
  } catch (e) {
    await refresh(`Install failed: ${(e && e.message) || e}.`);
  } finally {
    btn.disabled = false;
  }
});

el('sclToggle').addEventListener('change', async (e) => {
  const on = e.target.checked;
  e.target.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'scallion-set', on });
    await refresh(res && !res.enabled && on ? ERRORS[res.error] || '' : '');
  } catch (err) {
    await refresh(`Could not switch Scallion: ${(err && err.message) || err}.`);
  }
});

refresh();
