import { describe, expect, it, vi } from 'vitest';
import { checkStoreUpdates, findUpdates, fromStore, isNewer, parseFeed, STORE_FEED } from './store-updates.js';

const ID = 'pndhioipjjohbnjcfjgkiabiobjjhjdc';
const FEED = (version, codebase = 'https://tronbrowser.dev/api/store/extensions/featureagent/download.crx', appid = ID) => `<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='${appid}'>
    <updatecheck codebase='${codebase}' version='${version}' />
  </app>
</gupdate>`;

const STORE_EXT = { id: ID, name: 'feature.agent', version: '0.1.1', type: 'extension', installType: 'normal', updateUrl: `${STORE_FEED}?id=3f8788f0` };

describe('isNewer', () => {
  it('compares numerically, not as text', () => {
    expect(isNewer('1.2.10', '1.2.9')).toBe(true);
    expect(isNewer('0.1.2', '0.1.1')).toBe(true);
    expect(isNewer('0.1.1', '0.1.1')).toBe(false);
    expect(isNewer('0.1', '0.1.0')).toBe(false);
    expect(isNewer('0.9', '1.0')).toBe(false);
  });
});

describe('parseFeed', () => {
  it('reads the version and package for the extension it was asked about', () => {
    expect(parseFeed(FEED('0.1.2'), ID)).toEqual({ version: '0.1.2', url: 'https://tronbrowser.dev/api/store/extensions/featureagent/download.crx' });
  });
  it('ignores a feed about another extension, an empty feed and junk', () => {
    expect(parseFeed(FEED('9.9.9', undefined, 'a'.repeat(32)), ID)).toBeNull();
    expect(parseFeed("<gupdate xmlns='x' protocol='2.0'></gupdate>", ID)).toBeNull();
    expect(parseFeed('<html>502</html>', ID)).toBeNull();
    expect(parseFeed(FEED('latest'), ID)).toBeNull();
  });
  it('refuses a package that is not served by the store', () => {
    expect(parseFeed(FEED('0.1.2', 'https://evil.example/x.crx'), ID)).toBeNull();
    expect(parseFeed(FEED('0.1.2', 'https://tronbrowser.dev.evil.example/x.crx'), ID)).toBeNull();
  });
});

describe('fromStore', () => {
  it('is only extensions a person installed from our store', () => {
    expect(fromStore(STORE_EXT)).toBe(true);
    expect(fromStore({ ...STORE_EXT, installType: 'development' })).toBe(false); // bundled / unpacked
    expect(fromStore({ ...STORE_EXT, updateUrl: 'https://clients2.google.com/service/update2/crx' })).toBe(false);
    expect(fromStore({ ...STORE_EXT, updateUrl: undefined })).toBe(false);
    expect(fromStore({ ...STORE_EXT, type: 'theme' })).toBe(false);
  });
});

function fakeChrome({ installed = [STORE_EXT], stored = {} } = {}) {
  const local = { ...stored };
  return {
    management: { getAll: vi.fn(async () => installed) },
    storage: { local: { get: vi.fn(async (k) => ({ [k]: local[k] })), set: vi.fn(async (o) => Object.assign(local, o)) } },
    notifications: { create: vi.fn(async () => 'id') },
    runtime: { getURL: (p) => `chrome-extension://self/${p}` },
    _local: local,
  };
}
const fetchFeed = (version) => vi.fn(async () => ({ ok: true, text: async () => FEED(version) }));

describe('findUpdates', () => {
  it('reports a newer store version and nothing when up to date', async () => {
    const api = fakeChrome();
    expect(await findUpdates({ management: api.management, fetchImpl: fetchFeed('0.1.2') })).toEqual([
      { id: ID, name: 'feature.agent', from: '0.1.1', to: '0.1.2', url: 'https://tronbrowser.dev/api/store/extensions/featureagent/download.crx' },
    ]);
    expect(await findUpdates({ management: api.management, fetchImpl: fetchFeed('0.1.1') })).toEqual([]);
  });
  it('never asks the store about extensions that did not come from it', async () => {
    const fetchImpl = fetchFeed('9.0.0');
    const api = fakeChrome({ installed: [{ ...STORE_EXT, installType: 'development' }, { ...STORE_EXT, id: 'x', updateUrl: 'https://elsewhere.example/u.xml' }] });
    expect(await findUpdates({ management: api.management, fetchImpl })).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
  it('survives an unreachable store', async () => {
    const api = fakeChrome();
    expect(await findUpdates({ management: api.management, fetchImpl: vi.fn(async () => { throw new Error('offline'); }) })).toEqual([]);
    expect(await findUpdates({ management: api.management, fetchImpl: vi.fn(async () => ({ ok: false, text: async () => '' })) })).toEqual([]);
  });
});

describe('checkStoreUpdates', () => {
  it('notifies once per version, then again for the next one', async () => {
    const api = fakeChrome();
    await checkStoreUpdates(api, fetchFeed('0.1.2'));
    expect(api.notifications.create).toHaveBeenCalledTimes(1);
    expect(api.notifications.create.mock.calls[0][0]).toBe(`store-update:${ID}`);
    expect(api.notifications.create.mock.calls[0][1].title).toBe('feature.agent 0.1.2 is ready');
    await checkStoreUpdates(api, fetchFeed('0.1.2'));
    expect(api.notifications.create).toHaveBeenCalledTimes(1);
    await checkStoreUpdates(api, fetchFeed('0.1.3'));
    expect(api.notifications.create).toHaveBeenCalledTimes(2);
  });
  it('forgets an update once it has been installed', async () => {
    const api = fakeChrome();
    await checkStoreUpdates(api, fetchFeed('0.1.2'));
    expect(api._local.storeUpdatesPending[ID].to).toBe('0.1.2');
    api.management.getAll = vi.fn(async () => [{ ...STORE_EXT, version: '0.1.2' }]);
    await checkStoreUpdates(api, fetchFeed('0.1.2'));
    expect(api._local.storeUpdatesPending).toEqual({});
  });
});
