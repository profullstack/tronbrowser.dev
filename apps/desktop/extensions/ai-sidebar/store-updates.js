// Updates for extensions installed from tronbrowser.dev/store.
//
// A store extension is a packaged .crx whose manifest carries the store's
// update_url, and Chromium is meant to poll that by itself. The ungoogled engine
// cannot: its disable-webstore-urls patch removes the call that starts update
// checks, for every extension and every URL. So a store extension stayed on the
// version it was installed at, and "Update" on chrome://extensions waits forever
// on a check that never begins.
//
// This does the check instead. For each installed extension whose update URL is
// our store, read the store's feed; when it names a newer version, say so in a
// notification. Clicking it opens the store's .crx, and the engine's own install
// prompt puts the new version over the old one: same id, so its data is kept,
// and the engine still verifies the package signature. Nothing is installed
// without that click.

export const STORE_ORIGIN = 'https://tronbrowser.dev';
export const STORE_FEED = `${STORE_ORIGIN}/api/store/updates.xml`;
export const CHECK_ALARM = 'store-updates';
export const CHECK_EVERY_MINUTES = 360;
const NOTE_PREFIX = 'store-update:';
const PENDING_KEY = 'storeUpdatesPending';

/** "1.2.10" is newer than "1.2.9": numeric, field by field. Non-numeric fields count as 0. */
export function isNewer(candidate, current) {
  const a = String(candidate || '').split('.');
  const b = String(current || '').split('.');
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = Number.parseInt(a[i], 10) || 0;
    const y = Number.parseInt(b[i], 10) || 0;
    if (x !== y) return x > y;
  }
  return false;
}

/**
 * The newest version the store's update feed offers for `id`, or null. The feed
 * must be about that id and the package must come from the store itself, so a
 * feed cannot point an update at somebody else's file.
 */
export function parseFeed(xml, id) {
  const app = new RegExp(`<app\\b[^>]*\\bappid=['"]${id}['"][^>]*>([\\s\\S]*?)</app>`).exec(String(xml || ''));
  if (!app) return null;
  const check = /<updatecheck\b([^>]*)>/.exec(app[1]);
  if (!check) return null;
  const attr = (name) => (new RegExp(`\\b${name}=['"]([^'"]*)['"]`).exec(check[1]) || [])[1] || '';
  const version = attr('version');
  const url = attr('codebase');
  if (!/^\d+(\.\d+){0,3}$/.test(version)) return null;
  try {
    if (new URL(url).origin !== STORE_ORIGIN) return null;
  } catch {
    return null;
  }
  return { version, url };
}

/** Is this an extension a person installed from our store (not bundled, not unpacked)? */
export const fromStore = (ext) => !!ext && ext.type === 'extension' && ext.installType === 'normal'
  && typeof ext.updateUrl === 'string' && ext.updateUrl.startsWith(STORE_FEED);

/**
 * Store extensions with a newer version waiting: [{id, name, from, to, url}].
 * Never throws: an unreachable store means nothing to report this time.
 */
export async function findUpdates({ management = globalThis.chrome?.management, fetchImpl = globalThis.fetch } = {}) {
  let all;
  try {
    all = await management.getAll();
  } catch {
    return [];
  }
  const out = [];
  for (const ext of all.filter(fromStore)) {
    try {
      const res = await fetchImpl(ext.updateUrl, { cache: 'no-store', credentials: 'omit' });
      if (!res.ok) continue;
      const found = parseFeed(await res.text(), ext.id);
      if (found && isNewer(found.version, ext.version)) out.push({ id: ext.id, name: ext.name, from: ext.version, to: found.version, url: found.url });
    } catch { /* this one next time */ }
  }
  return out;
}

/**
 * Check now and notify about anything new. One notification per extension per
 * version: a person who dismissed "0.1.2 is ready" is not asked again until 0.1.3.
 */
export async function checkStoreUpdates(api = globalThis.chrome, fetchImpl = globalThis.fetch) {
  const updates = await findUpdates({ management: api.management, fetchImpl });
  const stored = (await api.storage.local.get(PENDING_KEY))[PENDING_KEY] || {};
  const pending = {};
  for (const u of updates) {
    pending[u.id] = { to: u.to, url: u.url, name: u.name };
    if (stored[u.id]?.to === u.to) continue; // already told them about this version
    await api.notifications.create(`${NOTE_PREFIX}${u.id}`, {
      type: 'basic',
      iconUrl: api.runtime.getURL('icons/icon-128.png'),
      title: `${u.name} ${u.to} is ready`,
      message: `You have ${u.from}. Click to update from the TronBrowser Store. Your settings and data are kept.`,
      requireInteraction: true,
    }).catch(() => {});
  }
  await api.storage.local.set({ [PENDING_KEY]: pending });
  return updates;
}

/** Wire it into the service worker: at browser start, every six hours, and on a notification click. */
export function installStoreUpdates(api = globalThis.chrome) {
  // Without one of these APIs (a missing permission, or a test double) there is
  // nothing to check with: skip quietly rather than throw, which would take the
  // rest of the service worker (proxy, Tor, Pit) down with it.
  if (!api?.runtime?.onStartup || !api.runtime.onInstalled || !api.runtime.onMessage || !api.alarms?.onAlarm || !api.notifications?.onClicked || !api.management) {
    return false;
  }
  const check = () => checkStoreUpdates(api).catch((err) => console.warn('store updates:', err));
  api.runtime.onStartup.addListener(check);
  api.runtime.onInstalled.addListener(() => {
    api.alarms.create(CHECK_ALARM, { periodInMinutes: CHECK_EVERY_MINUTES });
    check();
  });
  api.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === CHECK_ALARM) check();
  });
  api.notifications.onClicked.addListener(async (noteId) => {
    if (!noteId.startsWith(NOTE_PREFIX)) return;
    const pending = (await api.storage.local.get(PENDING_KEY))[PENDING_KEY] || {};
    const u = pending[noteId.slice(NOTE_PREFIX.length)];
    api.notifications.clear(noteId);
    // Opening the package is what makes the engine show its install prompt.
    if (u?.url) api.tabs.create({ url: u.url });
  });
  // The store page (and anything else in the browser) can ask for a check right now.
  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== 'store-updates:check') return undefined;
    checkStoreUpdates(api).then((updates) => sendResponse({ ok: true, updates }), () => sendResponse({ ok: false, updates: [] }));
    return true;
  });
  return true;
}
