import { describe, expect, it } from 'vitest';
import { parseLoopbackSocks, scallionProxyConfig, scallionView } from './scallion.js';

// What `c0mpute scallion doctor --mode native --json` prints today.
const DOCTOR_TODAY = {
  mode: 'native',
  ready: false,
  production_ready: false,
  blockers: ['native TUN client transport is not implemented', 'independent security review is outstanding'],
  built_experimental: ['signed relay descriptors'],
};
const installed = (extra = {}) => ({
  installed: true, path: '/home/u/.c0mpute/bin/c0mpute', version: '0.3.130',
  doctor: DOCTOR_TODAY, ready: false, socks: null, routing: false, error: null,
  install: { running: false, exitCode: null, tail: [], error: null }, ...extra,
});

describe('parseLoopbackSocks', () => {
  it('accepts loopback endpoints only', () => {
    expect(parseLoopbackSocks('127.0.0.1:9095')).toEqual({ host: '127.0.0.1', port: 9095 });
    expect(parseLoopbackSocks('[::1]:1080')).toEqual({ host: '::1', port: 1080 });
    for (const bad of ['10.0.0.1:9050', 'evil.example:1080', '127.0.0.1', '127.0.0.1:0', '127.0.0.1:99999', null, 9050]) {
      expect(parseLoopbackSocks(bad)).toBeNull();
    }
  });
});

describe('scallionProxyConfig', () => {
  it('is a SOCKS5 fixed_servers route with loopback bypassed, like Tor', () => {
    expect(scallionProxyConfig('127.0.0.1:9095')).toEqual({
      mode: 'fixed_servers',
      rules: {
        singleProxy: { scheme: 'socks5', host: '127.0.0.1', port: 9095 },
        bypassList: ['localhost', '127.0.0.1', '[::1]'],
      },
    });
  });
  it('refuses anything that is not a loopback endpoint', () => {
    expect(() => scallionProxyConfig('10.0.0.1:9050')).toThrow(/bad scallion socks/);
  });
});

describe('scallionView', () => {
  it('says not installed and offers Install', () => {
    const v = scallionView({ installed: false, install: { running: false, tail: [] } });
    expect(v.state).toBe('not-installed');
    expect(v.title).toBe('Not installed');
    expect(v.canInstall).toBe(true);
    expect(v.canToggle).toBe(false);
    expect(v.detail).toContain('NOT going through Scallion');
  });

  it('today: installed, not ready, toggle disabled, blockers listed', () => {
    const v = scallionView(installed());
    expect(v.state).toBe('not-ready');
    expect(v.title).toBe('Installed (c0mpute v0.3.130). Scallion client not ready');
    expect(v.detail).toContain('native TUN client transport is not implemented');
    expect(v.detail).toContain('TronBrowser traffic is NOT going through Scallion.');
    expect(v.blockers).toEqual(DOCTOR_TODAY.blockers);
    expect(v.canToggle).toBe(false);
    expect(v.on).toBe(false);
  });

  it('a doctor that says ready without a SOCKS client is still not ready', () => {
    const v = scallionView(installed({ doctor: { ...DOCTOR_TODAY, ready: true, blockers: [] } }));
    expect(v.state).toBe('not-ready');
    expect(v.detail).toContain('no local Scallion SOCKS client');
    expect(v.canToggle).toBe(false);
  });

  it('ready: toggle enabled but still off until routed', () => {
    const v = scallionView(installed({ ready: true, socks: '127.0.0.1:9095', doctor: { ...DOCTOR_TODAY, ready: true, socks: '127.0.0.1:9095', blockers: [] } }));
    expect(v.state).toBe('ready');
    expect(v.canToggle).toBe(true);
    expect(v.on).toBe(false);
    expect(v.detail).toContain('NOT going through Scallion');
  });

  it('only says "On" when the extension routes AND the helper cleared it', () => {
    const ready = installed({ ready: true, socks: '127.0.0.1:9095', routing: true });
    expect(scallionView(ready, true).title).toBe('On: routed through Scallion');
    expect(scallionView(ready, false).on).toBe(false);
    expect(scallionView({ ...ready, routing: false }, true).on).toBe(false);
    expect(scallionView(ready, true).detail).toContain('not anonymity');
  });

  it('covers a missing or stale helper', () => {
    expect(scallionView({ error: 'unreachable' }).state).toBe('unreachable');
    expect(scallionView(undefined).state).toBe('unreachable');
    expect(scallionView({ error: 'helper-stale' }).state).toBe('stale');
  });

  it('never promises anonymity', () => {
    const states = [installed(), installed({ ready: true, socks: '127.0.0.1:1' }),
      installed({ ready: true, socks: '127.0.0.1:1', routing: true })];
    for (const s of states) {
      const text = Object.values(scallionView(s, true)).join(' ');
      expect(text).not.toMatch(/\banonymous\b/i);
      for (const m of text.matchAll(/anonymity/gi)) expect(text.slice(m.index - 4, m.index)).toBe('not ');
    }
  });
});
