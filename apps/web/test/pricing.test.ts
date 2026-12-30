// /pricing is a static page Caddy rewrites to pricing.html, like /terms. The
// site has one price: the extension listing fee. The page states it as plain
// HTML, and this test holds that number to LISTING_FEE_CENTS, the constant the
// store checkout charges (services/api/src/store/payments.ts), so the page and
// the checkout cannot drift apart without a red test.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LISTING_FEE_CENTS, LISTING_FEE_CURRENCY } from '../../../services/api/src/store/payments.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const PUBLIC = join(HERE, '..', 'public');
const STORE = join(ROOT, 'apps', 'extensions', 'public');
const read = (p: string) => readFileSync(p, 'utf8');

/** Cents as the page writes them: 100 -> "$1", 250 -> "$2.50". */
const usd = (cents: number) => `$${(cents / 100).toFixed(2).replace(/\.00$/, '')}`;

/** The page without its shared footer block (which is the same on every page). */
function body(html: string): string {
  const main = html.slice(html.indexOf('<body>'), html.indexOf('<div data-profullstack-footer'));
  expect(main.length).toBeGreaterThan(200);
  return main;
}

describe('/pricing', () => {
  const html = read(join(PUBLIC, 'pricing.html'));

  it('has its title, heading and canonical URL', () => {
    expect(html).toMatch(/<title>Pricing[^<]*<\/title>/);
    expect(html).toContain('<h1>Pricing</h1>');
    expect(html).toContain('<link rel="canonical" href="https://tronbrowser.dev/pricing" />');
  });

  it('shows the listing fee the store checkout charges', () => {
    const m = html.match(/<strong[^>]*id="listing-fee"[^>]*data-listing-fee-cents="(\d+)"[^>]*data-currency="([a-z]+)"[^>]*>([^<]+)<\/strong>/);
    expect(m, 'the #listing-fee element').not.toBeNull();
    expect(Number(m![1])).toBe(LISTING_FEE_CENTS);
    expect(m![2]).toBe(LISTING_FEE_CURRENCY);
    expect(m![3]).toBe(usd(LISTING_FEE_CENTS));
    expect(usd(LISTING_FEE_CENTS)).toBe('$1');
    expect(html).toContain(`${usd(LISTING_FEE_CENTS)}</strong> once per listing.`);
  });

  it('states no other price anywhere on the page', () => {
    const prices = `${body(html)} ${html.match(/<meta name="description" content="([^"]*)"/)![1]}`.match(/\$\d[\d.,]*/g) ?? [];
    expect(prices.length).toBeGreaterThanOrEqual(2);
    for (const p of prices) expect(p).toBe(usd(LISTING_FEE_CENTS));
  });

  it('says what is free', () => {
    const main = body(html);
    expect(main).toContain('<h2>Free</h2>');
    expect(main).toContain('TronBrowser is free.');
    expect(main).toContain('<li>The browser. It is open source under the MIT License.</li>');
    expect(main).toContain('Installing extensions from the <a href="/store/">store</a>.');
  });

  it('links into the listing flow, and that page exists', () => {
    expect(body(html)).toContain('<a class="btn" id="publish" href="/store/submit.html">Publish an extension</a>');
    expect(existsSync(join(STORE, 'submit.html'))).toBe(true);
    // The publish form is where the fee is paid.
    expect(read(join(STORE, 'submit.html'))).toContain(`Pay the ${usd(LISTING_FEE_CENTS)} listing fee`);
  });

  it('is plain HTML: the price needs no script and no request', () => {
    const main = body(html);
    expect(main).not.toMatch(/<script/i);
    expect(main).not.toMatch(/fetch\(|XMLHttpRequest/);
  });

  it('has no em or en dashes', () => {
    expect(body(html)).not.toMatch(/[–—]/);
    expect(html.slice(0, html.indexOf('<body>'))).not.toMatch(/[–—]/);
  });

  it('Caddy serves /pricing and caches it like the other pages', () => {
    const caddy = read(join(ROOT, 'Caddyfile'));
    expect(caddy).toMatch(/@pricing path \/pricing\s+rewrite @pricing \/pricing\.html/);
    expect(caddy).toMatch(/@code path [^\n]* \/pricing[ \n]/);
  });

  it('is linked from the home page, the footer of every page, the sitemap and llms.txt', () => {
    expect(read(join(PUBLIC, 'index.html'))).toContain('<a class="store-link" href="/pricing">Pricing</a>');
    let pages = 0;
    for (const dir of [PUBLIC, STORE]) {
      for (const f of readdirSync(dir).filter((n) => n.endsWith('.html'))) {
        const page = read(join(dir, f));
        if (!page.includes('data-profullstack-footer')) continue;
        pages++;
        expect(page, f).toContain('{"label":"Pricing","href":"/pricing"},{"label":"Privacy","href":"/privacy"}');
        expect(page, f).toContain('<a href="/pricing">Pricing</a><a href="/privacy">Privacy</a>');
      }
    }
    expect(pages).toBeGreaterThanOrEqual(15);
    expect(read(join(PUBLIC, 'sitemap.xml'))).toContain('<loc>https://tronbrowser.dev/pricing</loc>');
    expect(read(join(PUBLIC, 'llms.txt'))).toContain('[Pricing](https://tronbrowser.dev/pricing)');
    expect(read(join(PUBLIC, 'llms-full.txt'))).toContain('- Pricing: https://tronbrowser.dev/pricing');
  });
});
