import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('extension network helper requests', () => {
  let listeners;
  let fetchMock;

  beforeEach(async () => {
    vi.resetModules();
    listeners = [];
    const done = () => vi.fn().mockResolvedValue(undefined);
    const storage = () => ({ get: vi.fn().mockResolvedValue({}), set: done(), remove: done() });
    vi.stubGlobal('chrome', {
      sidePanel: { setPanelBehavior: done() },
      action: {
        onClicked: { addListener: vi.fn() }, setBadgeText: done(),
        setBadgeBackgroundColor: done(), setTitle: done(),
      },
      runtime: {
        onInstalled: { addListener: vi.fn() },
        onMessage: { addListener: (listener) => listeners.push(listener) },
        sendMessage: done(),
      },
      storage: { local: storage(), session: storage(), onChanged: { addListener: vi.fn() } },
      webNavigation: { onBeforeNavigate: { addListener: vi.fn() } },
      tabs: {
        onUpdated: { addListener: vi.fn() }, onRemoved: { addListener: vi.fn() }, update: done(),
      },
      declarativeNetRequest: { updateSessionRules: done() },
      proxy: { settings: { set: done(), clear: done() } },
      privacy: { network: { webRTCIPHandlingPolicy: { set: done(), clear: done() } } },
    });
    fetchMock = vi.fn(async (url) => ({
      json: async () => url.endsWith('/pit/start')
        ? { started: true, port: 9081, check: { ok: true } }
        : { started: true, ready: true, IsTor: true },
    }));
    vi.stubGlobal('fetch', fetchMock);
    await import('./background.js');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  function send(message) {
    return new Promise((resolve, reject) => {
      if (!listeners.some((listener) => listener(message, {}, resolve) === true)) {
        reject(new Error('No listener handled ' + message.type));
      }
    });
  }

  function helperCalls() {
    return fetchMock.mock.calls.filter(([url]) => url.startsWith('http://127.0.0.1:9061/'));
  }

  function expectSimpleRequests() {
    for (const [, options] of helperCalls()) {
      expect(options.headers).toBeUndefined();
      expect(options.body).toBeUndefined();
      expect(options.signal).toBeInstanceOf(AbortSignal);
    }
  }

  it('starts and stops Pit using simple POST requests to literal loopback', async () => {
    expect(await send({ type: 'pit-set', on: true })).toMatchObject({ enabled: true, port: 9081 });
    expect(await send({ type: 'pit-set', on: false })).toEqual({ enabled: false });
    expect(helperCalls().map(([url, options]) => [new URL(url).pathname, options.method]))
      .toEqual([['/pit/start', 'POST'], ['/pit/stop', 'POST']]);
    expectSimpleRequests();
  });

  it('refuses Scallion while the doctor is not ready and never touches the proxy', async () => {
    fetchMock.mockImplementation(async (url) => ({
      ok: true,
      json: async () => url.endsWith('/scallion/start')
        ? { started: false, routing: false, ready: false, error: 'not-ready', blockers: ['independent security review is outstanding'] }
        : {},
    }));
    const res = await send({ type: 'scallion-set', on: true });
    expect(res).toMatchObject({ enabled: false, error: 'not-ready' });
    expect(res.status.blockers).toEqual(['independent security review is outstanding']);
    expect(chrome.proxy.settings.set).not.toHaveBeenCalled();
    expect(helperCalls().map(([url, options]) => [new URL(url).pathname, options.method]))
      .toEqual([['/scallion/start', 'POST']]);
    expectSimpleRequests();
  });

  it('routes through a ready Scallion SOCKS client and reverts when traffic does not flow', async () => {
    let verify = false;
    fetchMock.mockImplementation(async (url) => {
      if (url.startsWith('https://my.ip.pit.world/')) {
        if (!verify) throw new Error('socks dead');
        return { ok: true, json: async () => ({ ip: '203.0.113.7' }) };
      }
      return {
        ok: true,
        json: async () => url.endsWith('/scallion/start')
          ? { started: true, routing: true, ready: true, socks: '127.0.0.1:9095', host: '127.0.0.1', port: 9095 }
          : { stopped: true },
      };
    });
    const failed = await send({ type: 'scallion-set', on: true });
    expect(failed).toMatchObject({ enabled: false, error: 'verify-failed' });
    const sets = chrome.proxy.settings.set.mock.calls.map(([arg]) => arg.value);
    expect(sets[0].rules.singleProxy).toEqual({ scheme: 'socks5', host: '127.0.0.1', port: 9095 });
    expect(sets.at(-1)).toEqual({ mode: 'system' });
    expect(helperCalls().map(([url]) => new URL(url).pathname)).toEqual(['/scallion/start', '/scallion/stop']);

    verify = true;
    expect(await send({ type: 'scallion-set', on: true })).toMatchObject({ enabled: true, check: { ok: true, ip: '203.0.113.7' } });
    expect(chrome.privacy.network.webRTCIPHandlingPolicy.set).toHaveBeenCalledWith({ value: 'disable_non_proxied_udp' });
  });

  it('keeps Scallion and Tor exclusive', async () => {
    chrome.storage.local.get.mockResolvedValue({ torEnabled: true });
    expect(await send({ type: 'scallion-set', on: true })).toMatchObject({ enabled: false, error: 'tor-on' });
    chrome.storage.local.get.mockResolvedValue({ scallionEnabled: true });
    expect(await send({ type: 'pit-set', on: true })).toMatchObject({ enabled: false, error: 'scallion-on' });
  });

  it('uses POST for Tor mutations and GET only for status', async () => {
    expect(await send({ type: 'tor-set', on: true })).toMatchObject({ enabled: true });
    expect(await send({ type: 'tor-set', on: false })).toEqual({ enabled: false });
    expect(helperCalls().map(([url, options]) => [new URL(url).pathname, options.method]))
      .toEqual([['/start', 'POST'], ['/status', 'GET'], ['/stop', 'POST']]);
    expectSimpleRequests();
  });
});
