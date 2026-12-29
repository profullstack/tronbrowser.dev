// The launcher keeps the bundled extensions current from the store. These run
// the real script against a stub browser and a local stand-in for the store,
// and pin the part that was missing: a release published while the browser is
// open has to be found and staged without a restart, so that one restart is
// enough to use it. Staged means <name>.next: nothing a running browser loaded
// is touched (launcher.test.ts covers that rule); the next launch that finds
// the browser closed makes it the live copy.

import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const LAUNCHER = join(HERE, '..', 'launcher', 'tronbrowser');

const manifest = (version: string) => JSON.stringify({ manifest_version: 3, name: 'MarkSyncr', version });

/** A zip holding a manifest at `version`, made with the system zip. */
function bundleOf(dir: string, version: string): Buffer {
  const src = join(dir, `bundle-${version}`);
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'manifest.json'), manifest(version));
  const out = join(dir, `bundle-${version}.zip`);
  execFileSync('zip', ['-q', '-j', out, join(src, 'manifest.json')]);
  return readFileSync(out);
}

type Store = { url: string; publish: (version: string) => void; hits: () => number; close: () => Promise<void> };

/** A stand-in for the store: one listing, whose version can change mid-test. */
async function startStore(dir: string, initial: string): Promise<Store> {
  let version = initial;
  let hits = 0;
  const server: Server = createServer((req, res) => {
    if (req.url === '/api/store/extensions/marksyncr') {
      hits += 1;
      const port = (server.address() as AddressInfo).port;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          slug: 'marksyncr',
          version: { version, bundleUrl: `http://127.0.0.1:${port}/bundle/${version}.zip`, crxUrl: null },
          status: 'live',
        }),
      );
      return;
    }
    const bundle = req.url?.match(/^\/bundle\/([0-9.]+)\.zip$/);
    if (bundle) {
      res.setHeader('content-type', 'application/zip');
      res.end(bundleOf(dir, bundle[1]!));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    publish: (next) => {
      version = next;
    },
    hits: () => hits,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

type Setup = { home: string; data: string; script: string; env: Record<string, string>; stop: string };

/**
 * A launcher beside a bundled MarkSyncr 0.9.0, and a stub browser that stays
 * open until `stop` exists. Like Chromium, the stub holds the profile's
 * SingletonLock (a symlink to <host>-<pid>) for as long as it runs, which is
 * how the launcher tells that a browser is open.
 */
function setup(store: Store, interval: string): Setup {
  const home = mkdtempSync(join(tmpdir(), 'tron-ext-update-'));
  const dir = join(home, 'bin');
  mkdirSync(join(dir, 'extensions', 'marksyncr'), { recursive: true });
  writeFileSync(join(dir, 'extensions', 'marksyncr', 'manifest.json'), manifest('0.9.0'));
  const script = join(dir, 'tronbrowser');
  copyFileSync(LAUNCHER, script);
  chmodSync(script, 0o755);

  const stop = join(home, 'stop');
  const data = join(home, 'profile');
  const browser = join(dir, 'ungoogled-chromium');
  writeFileSync(
    browser,
    [
      '#!/bin/sh',
      'if [ "${1:-}" = "--version" ]; then echo "Chromium 100.0.0.0"; exit 0; fi',
      `mkdir -p "${data}"`,
      `ln -sfn "${hostname()}-$$" "${data}/SingletonLock"`,
      `while [ ! -e "${stop}" ]; do sleep 0.2; done`,
      `rm -f "${data}/SingletonLock"`,
      'exit 0',
    ].join('\n'),
    { mode: 0o755 },
  );

  return {
    home,
    data,
    script,
    stop,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      TRONBROWSER_BROWSER: browser,
      TRONBROWSER_DATA: data,
      TRONBROWSER_VERBOSE: '1',
      TRONBROWSER_STORE: store.url,
      TRONBROWSER_EXT_UPDATE_INTERVAL: interval,
    },
  };
}

const versionAt = (s: Setup, name: string): string | null => {
  const path = join(s.data, 'extensions-updated', name, 'manifest.json');
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')).version as string) : null;
};
/** The copy waiting to go live, and the copy a browser loads. */
const stagedVersion = (s: Setup): string | null => versionAt(s, 'marksyncr.next');
const liveVersion = (s: Setup): string | null => versionAt(s, 'marksyncr');

const until = async (probe: () => boolean, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (probe()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return probe();
};

/** Whether anything is still running with this test's home in its command line. */
const leftovers = (home: string): string[] =>
  spawnSync('pgrep', ['-af', home], { encoding: 'utf8' })
    .stdout.split('\n')
    .filter((line) => line && !line.includes('pgrep'));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function launch(s: Setup, extraEnv: Record<string, string> = {}): ChildProcess {
  const child = spawn('sh', [s.script], { env: { ...s.env, ...extraEnv }, stdio: 'ignore' });
  cleanups.push(() => {
    writeFileSync(s.stop, '');
    child.kill();
  });
  return child;
}

describe('bundled extensions, kept current from the store', () => {
  it('stages a release published while the browser is open, and stops watching when it closes', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'tron-ext-store-'));
    const store = await startStore(scratch, '0.9.0');
    cleanups.push(() => store.close());
    cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
    const s = setup(store, '1');
    cleanups.push(() => rmSync(s.home, { recursive: true, force: true }));

    launch(s);
    // The check at launch finds nothing newer than what is bundled.
    expect(await until(() => store.hits() >= 1, 8000)).toBe(true);
    expect(stagedVersion(s)).toBeNull();

    // A release lands while the browser is running.
    store.publish('0.10.0');
    expect(await until(() => stagedVersion(s) === '0.10.0', 15000)).toBe(true);
    // The line is written just after the copy is moved into place, so wait for
    // it rather than reading the log the instant the copy appears.
    const logged = () =>
      readFileSync(join(s.data, 'extension-update.log'), 'utf8').includes(
        'marksyncr 0.10.0 staged from the store (active once the browser is restarted)',
      );
    expect(await until(logged, 5000)).toBe(true);
    // Staged beside the live copy, not over it: the open browser is untouched.
    expect(liveVersion(s)).toBeNull();
    // It is being watched, by one watcher.
    expect(existsSync(join(s.data, 'extension-update.watch'))).toBe(true);

    // The browser closes: the watch ends by itself and leaves nothing behind.
    writeFileSync(s.stop, '');
    expect(await until(() => leftovers(s.home).length === 0, 15000)).toBe(true);
    expect(existsSync(join(s.data, 'extension-update.watch'))).toBe(false);
    const after = store.hits();
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(store.hits()).toBe(after);
  }, 60000);

  it('loads the staged copy on the next launch, so one restart is enough', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'tron-ext-store-'));
    const store = await startStore(scratch, '0.10.0');
    cleanups.push(() => store.close());
    cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
    const s = setup(store, '1');
    cleanups.push(() => rmSync(s.home, { recursive: true, force: true }));

    launch(s);
    expect(await until(() => stagedVersion(s) === '0.10.0', 15000)).toBe(true);
    // Let the browser come up and be seen before closing it. A watch that never
    // saw a browser waits half a minute for one, which is right for a slow
    // start and would only make this test slow.
    expect(await until(() => leftovers(s.home).some((line) => line.includes('ungoogled-chromium')), 15000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    writeFileSync(s.stop, '');
    expect(await until(() => leftovers(s.home).length === 0, 15000), leftovers(s.home).join(' | ')).toBe(true);

    // Second launch: a stub that records what it was told to load, then exits.
    rmSync(s.stop);
    const argvOut = join(s.home, 'argv.txt');
    writeFileSync(
      s.env.TRONBROWSER_BROWSER!,
      [
        '#!/bin/sh',
        'if [ "${1:-}" = "--version" ]; then echo "Chromium 100.0.0.0"; exit 0; fi',
        `for a in "$@"; do printf '%s\\n' "$a" >> "${argvOut}"; done`,
        'exit 0',
      ].join('\n'),
      { mode: 0o755 },
    );
    const second = spawnSync('sh', [s.script], { env: { ...s.env, TRONBROWSER_NO_EXT_UPDATE: '1' }, encoding: 'utf8' });
    expect(second.status).toBe(0);
    const loaded = readFileSync(argvOut, 'utf8')
      .split('\n')
      .filter((a) => a.startsWith('--load-extension='))
      .join(',');
    expect(loaded).toContain(join(s.data, 'extensions-updated', 'marksyncr'));
    expect(loaded).not.toContain('marksyncr.next');
    expect(liveVersion(s)).toBe('0.10.0');
    expect(stagedVersion(s)).toBeNull();
  }, 60000);

  it('starts one watch per profile, however many times the launcher runs', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'tron-ext-store-'));
    const store = await startStore(scratch, '0.9.0');
    cleanups.push(() => store.close());
    cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));
    const s = setup(store, '2');
    cleanups.push(() => rmSync(s.home, { recursive: true, force: true }));

    // Opening a link in a running browser runs the launcher again each time.
    launch(s);
    expect(await until(() => existsSync(join(s.data, 'extension-update.watch')), 8000)).toBe(true);
    launch(s);
    launch(s);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const watchers = leftovers(s.home).filter((line) => line.includes('tronbrowser') && !line.includes('ungoogled-chromium'));
    expect(watchers.length).toBeLessThanOrEqual(1);
  }, 60000);

  it('does not watch at all when it is switched off, or nothing is bundled', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'tron-ext-store-'));
    const store = await startStore(scratch, '0.10.0');
    cleanups.push(() => store.close());
    cleanups.push(() => rmSync(scratch, { recursive: true, force: true }));

    const off = setup(store, '1');
    cleanups.push(() => rmSync(off.home, { recursive: true, force: true }));
    launch(off, { TRONBROWSER_NO_EXT_UPDATE: '1' });
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(store.hits()).toBe(0);
    expect(stagedVersion(off)).toBeNull();

    const bare = setup(store, '1');
    cleanups.push(() => rmSync(bare.home, { recursive: true, force: true }));
    rmSync(join(bare.home, 'bin', 'extensions'), { recursive: true, force: true });
    launch(bare);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(store.hits()).toBe(0);
    expect(existsSync(join(bare.data, 'extension-update.watch'))).toBe(false);
  }, 60000);

  it('falls back to the default interval when given nonsense', () => {
    const text = readFileSync(LAUNCHER, 'utf8');
    const block = text.slice(text.indexOf('EXT_UPDATE_INTERVAL="${TRONBROWSER_EXT_UPDATE_INTERVAL'), text.indexOf('# "1.2.10" is newer'));
    for (const value of ['', 'soon', '-5', '1.5', '0']) {
      const out = spawnSync('sh', ['-c', `${block}\nprintf %s "$EXT_UPDATE_INTERVAL"`], {
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TRONBROWSER_EXT_UPDATE_INTERVAL: value },
        encoding: 'utf8',
      });
      expect(out.stdout, JSON.stringify(value)).toBe('1800');
    }
  });
});
