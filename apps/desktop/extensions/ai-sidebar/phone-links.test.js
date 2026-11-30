import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const SRC = readFileSync(new URL('./phone-links.js', import.meta.url), 'utf8');

// Runs the content script in a bare context: no DOM, just what it touches at load.
function load(hostname) {
  const listeners = [];
  const ctx = {
    location: { hostname },
    document: { documentElement: { dataset: {} }, addEventListener: (type) => listeners.push(type) },
  };
  ctx.globalThis = ctx;
  vm.runInNewContext(SRC, ctx);
  return { fn: ctx.__tronPhoneHandlerUrl, dataset: ctx.document.documentElement.dataset, listeners };
}

describe('phone-links content script', () => {
  const { fn, listeners } = load('example.com');

  it('sends tel: and sms: to smshub.dev/handle', () => {
    expect(fn('tel:+18885264640', 'example.com')).toBe('https://smshub.dev/handle?uri=tel%3A%2B18885264640');
    expect(fn(' sms:+19166599471?body=hi ', 'example.com')).toBe(
      'https://smshub.dev/handle?uri=sms%3A%2B19166599471%3Fbody%3Dhi',
    );
    expect(fn('SMSTO:5551234567', 'example.com')).toMatch(/^https:\/\/smshub\.dev\/handle\?uri=/);
  });

  it('leaves other links alone', () => {
    expect(fn('https://example.com', 'example.com')).toBeNull();
    expect(fn('mailto:a@b.test', 'example.com')).toBeNull();
    expect(fn('/tel:nope', 'example.com')).toBeNull();
    expect(fn(null, 'example.com')).toBeNull();
  });

  it('listens for click and middle-click', () => {
    expect(listeners).toEqual(['click', 'auxclick']);
  });

  it('stays out of smshub.dev and marks it', () => {
    const smshub = load('smshub.dev');
    expect(smshub.listeners).toEqual([]);
    expect(smshub.dataset.tronPhoneLinks).toBe('smshub');
    expect(fn('tel:+18885264640', 'www.smshub.dev')).toBeNull();
  });
});
