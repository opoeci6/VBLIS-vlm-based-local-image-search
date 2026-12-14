// @vitest-environment node
// The whole updater against a fake GitHub (an in-memory fetch), throwaway signing keys, and fake
// stop / spawn / quit functions. No network, no Electron, no process.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RELEASES_PAGE, REPO } from './config.js';
import { UPDATE_PUBLIC_KEY_PEM } from './publicKey.js';
import { createUpdater } from './updater.js';
import { RuntimeError } from '../runtime/errors.js';
import { makeManifest } from '../runtime/test-helpers.js';
import { downloadUrl, fetchFor, makeFetch, makeKeyPair, makeTempDir, quiet, releaseEntry, removeTempDir, sha256, signedRelease } from './test-helpers.js';

const KEY = makeKeyPair();
const OTHER_KEY = makeKeyPair();
const NOW = Date.parse('2026-12-15T12:00:00Z');
const INSTALLER = 'VBLIS-Setup-0.10.1.exe';

let root;
let downloadDir;
let updaters;
beforeEach(() => {
  root = makeTempDir();
  downloadDir = path.join(root, 'updates');
  updaters = [];
});
afterEach(() => {
  for (const updater of updaters) updater.dispose();
  removeTempDir(root);
});

const phasesOf = (states) => states.map((state) => state.phase).filter((phase, index, all) => phase !== all[index - 1]);

/**
 * release     options of signedRelease (the release the fake GitHub offers; false: none newer)
 * mutate      (signed) => void, before the fake fetch is made (tamper with a file)
 * Everything else goes to createUpdater.
 */
function build({ release = {}, mutate, list, current = '0.10.0', kind = 'installer', runtimeInfo, hold = null, publicKeyPem = KEY.publicKeyPem, omitKey = false, ...extra } = {}) {
  const signed = signedRelease({ privateKey: KEY.privateKey, ...release });
  mutate?.(signed);
  const fetchFn = fetchFor(list ?? (release === false ? [] : [signed.entry]), signed);
  const events = [];
  // Like the real one, it leaves the verified installer in the folder (the updater hashes it again at install)
  const downloadPart = vi.fn(async ({ part, dir, onProgress }) => {
    onProgress?.({ bytesDone: 10, bytesTotal: part.size });
    if (hold) await new Promise((resolve) => (hold.release = resolve));
    onProgress?.({ bytesDone: part.size, bytesTotal: part.size });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, part.name), signed.installer);
    return path.join(dir, part.name);
  });
  const openExternal = vi.fn(async () => {});
  const spawnInstaller = vi.fn(async (file, args) => {
    events.push(['spawn', file, args]);
    return true;
  });
  const updater = createUpdater({
    currentVersion: current,
    kind,
    fetch: fetchFn,
    downloadDir,
    publicKeyPem: omitKey ? undefined : publicKeyPem,
    getRuntimeInfo: () => runtimeInfo ?? { variant: null, installedKeys: new Set(), busy: false },
    stopBackend: async () => {
      events.push('stopBackend');
    },
    spawnInstaller,
    quit: () => events.push('quit'),
    openExternal,
    downloadPart,
    now: () => NOW,
    logger: quiet,
    stateIntervalMs: 0,
    ...extra,
  });
  updaters.push(updater);
  const states = [];
  updater.subscribe((state) => states.push(state));
  return { updater, signed, fetchFn, events, downloadPart, openExternal, spawnInstaller, states };
}

async function ready(options) {
  const ctx = build(options);
  await ctx.updater.check();
  await ctx.updater.whenIdle();
  expect(ctx.updater.getState().phase, JSON.stringify(ctx.updater.getState())).toBe('ready');
  return ctx;
}

describe('state', () => {
  it('starts idle with exactly the documented shape', () => {
    const { updater } = build();
    expect(updater.getState()).toEqual({ version: '0.10.0', kind: 'installer', phase: 'idle', latest: null, progress: null, error: null, checkedAt: null });
  });

  it('gives copies, and can be sent over IPC', async () => {
    const { updater } = await ready();
    const state = updater.getState();
    state.latest.version = 'changed';
    state.error = { code: 'x' };
    expect(updater.getState().latest.version).toBe('0.10.1');
    expect(updater.getState().error).toBeNull();
    expect(() => structuredClone(updater.getState())).not.toThrow();
  });

  it('unsubscribes', async () => {
    const { updater } = build();
    const seen = [];
    const off = updater.subscribe((state) => seen.push(state.phase));
    off();
    await updater.check();
    expect(seen).toEqual([]);
  });

  it('keeps going when a listener throws', async () => {
    const { updater } = build();
    updater.subscribe(() => {
      throw new Error('boom');
    });
    await expect(updater.check()).resolves.toMatchObject({ phase: 'ready' });
  });

  it('treats an unknown kind as dev (it never downloads)', async () => {
    const { updater, downloadPart } = build({ kind: 'something' });
    await updater.check();
    expect(updater.getState()).toMatchObject({ kind: 'dev', phase: 'available' });
    expect(downloadPart).not.toHaveBeenCalled();
  });

  it('never uses the real public key unless it is given', () => {
    // the tests above pass a throwaway key; the default is the shipped one
    expect(typeof UPDATE_PUBLIC_KEY_PEM).toBe('string');
    expect(UPDATE_PUBLIC_KEY_PEM).not.toBe(KEY.publicKeyPem);
  });
});

describe('check: up to date, offline, unavailable', () => {
  it('goes back to idle with no latest when nothing newer exists', async () => {
    const { updater, states } = build({ current: '0.10.1' });
    const state = await updater.check();
    expect(state).toMatchObject({ phase: 'idle', latest: null, error: null, checkedAt: '2026-12-15T12:00:00.000Z' });
    expect(phasesOf(states)).toEqual(['checking', 'idle']);
  });

  it('reports offline and does not set checkedAt', async () => {
    const fetchFn = makeFetch(new Map([[`https://api.github.com/repos/${REPO}/releases?per_page=30`, { throws: new TypeError('fetch failed') }]]));
    const { updater } = build({ fetch: fetchFn });
    const state = await updater.check();
    expect(state).toMatchObject({ phase: 'error', error: { code: 'offline' }, latest: null, checkedAt: null });
  });

  it('reports unavailable for an HTTP error', async () => {
    const fetchFn = makeFetch(new Map([[`https://api.github.com/repos/${REPO}/releases?per_page=30`, { status: 403, body: '{}' }]]));
    const { updater } = build({ fetch: fetchFn });
    expect(await updater.check()).toMatchObject({ phase: 'error', error: { code: 'unavailable' } });
  });

  it('can check again after an error', async () => {
    const url = `https://api.github.com/repos/${REPO}/releases?per_page=30`;
    const signed = signedRelease({ privateKey: KEY.privateKey });
    const routes = new Map([[url, { throws: new TypeError('fetch failed') }]]);
    const fetchFn = makeFetch(routes);
    const { updater } = build({ fetch: fetchFn });
    await updater.check();
    expect(updater.getState().error.code).toBe('offline');
    routes.set(url, JSON.stringify([signed.entry]));
    for (const [u, body] of signed.routes) routes.set(u, body);
    await updater.check();
    await updater.whenIdle();
    expect(updater.getState()).toMatchObject({ phase: 'ready', error: null });
  });

  it('does nothing while a check is running', async () => {
    const { updater, fetchFn } = build();
    const first = updater.check();
    const second = await updater.check();
    expect(second.phase).toBe('checking');
    await first;
    await updater.whenIdle();
    expect(fetchFn.calls.filter((url) => url.includes('/releases?'))).toHaveLength(1);
  });

  it.each(['downloading', 'ready', 'installing'])('does nothing while %s', async (phase) => {
    const gate = { release: null };
    const ctx = build({ hold: phase === 'downloading' ? gate : null });
    await ctx.updater.check();
    await vi.waitFor(() => expect(ctx.updater.getState().phase).toBe(phase === 'downloading' ? 'downloading' : 'ready'));
    if (phase === 'installing') await ctx.updater.install();
    const calls = ctx.fetchFn.calls.length;
    expect((await ctx.updater.check()).phase).toBe(phase);
    expect(ctx.fetchFn.calls.length).toBe(calls);
    gate.release?.();
    await ctx.updater.whenIdle();
  });
});

describe('check: an update for the installer build', () => {
  it('verifies, downloads, and is ready', async () => {
    const { updater, states, downloadPart, signed } = build();
    const state = await updater.check();
    expect(state.phase).not.toBe('checking');
    await updater.whenIdle();
    expect(phasesOf(states)).toEqual(['checking', 'available', 'downloading', 'ready']);
    expect(updater.getState()).toEqual({
      version: '0.10.0',
      kind: 'installer',
      phase: 'ready',
      latest: { version: '0.10.1', publishedAt: '2026-12-15T10:00:00Z', installerBytes: signed.installer.length, packsBytes: null },
      progress: null,
      error: null,
      checkedAt: '2026-12-15T12:00:00.000Z',
    });
    expect(downloadPart).toHaveBeenCalledTimes(1);
    const args = downloadPart.mock.calls[0][0];
    expect(args.part).toEqual({ name: INSTALLER, size: signed.installer.length, sha256: sha256(signed.installer) });
    expect(args.url).toBe(downloadUrl('v0.10.1', INSTALLER));
    expect(args.dir).toBe(downloadDir);
    expect(typeof args.fetch).toBe('function');
    expect(args.signal).toBeInstanceOf(AbortSignal);
  });

  it('shows the progress while downloading', async () => {
    const { updater, states } = build();
    await updater.check();
    await updater.whenIdle();
    const progress = states.filter((state) => state.phase === 'downloading').map((state) => state.progress);
    expect(progress[0]).toEqual({ bytesDone: 0, bytesTotal: expect.any(Number) });
    expect(progress.at(-1)).toEqual({ bytesDone: progress.at(-1).bytesTotal, bytesTotal: progress.at(-1).bytesTotal });
  });

  it('throttles progress but sends the last one', async () => {
    const downloadPart = vi.fn(async ({ part, dir, onProgress }) => {
      for (let done = 1; done <= 50; done += 1) onProgress({ bytesDone: done, bytesTotal: 50 });
      return path.join(dir, part.name);
    });
    const { updater, states } = build({ downloadPart, stateIntervalMs: 60_000 });
    await updater.check();
    await updater.whenIdle();
    expect(states.filter((state) => state.phase === 'downloading').length).toBeLessThan(5);
    expect(updater.getState().phase).toBe('ready');
  });

  it('offers a dry-run build the same download', async () => {
    const { updater, downloadPart } = build({ kind: 'dry-run' });
    await updater.check();
    await updater.whenIdle();
    expect(updater.getState()).toMatchObject({ kind: 'dry-run', phase: 'ready' });
    expect(downloadPart).toHaveBeenCalledTimes(1);
  });

  it('does not download without a folder to download into', async () => {
    const { updater, downloadPart } = build({ downloadDir: null });
    await updater.check();
    expect(updater.getState().phase).toBe('available');
    expect(downloadPart).not.toHaveBeenCalled();
  });

  it('finds the final release for a release candidate', async () => {
    const { updater } = await ready({ current: '0.10.1-rc.1' });
    expect(updater.getState().latest.version).toBe('0.10.1');
  });

  it('ignores a pre-release when running a final version, and offers it to a pre-release', async () => {
    const options = { release: { version: '0.10.2-rc.1', prerelease: true } };
    const stable = build(options);
    expect((await stable.updater.check()).phase).toBe('idle');
    const candidate = build({ ...options, current: '0.10.2-rc.0' });
    await candidate.updater.check();
    await candidate.updater.whenIdle();
    expect(candidate.updater.getState().latest.version).toBe('0.10.2-rc.1');
  });
});

describe('check: notify-only builds', () => {
  it.each(['portable', 'dev'])('%s tells but never downloads', async (kind) => {
    const { updater, downloadPart, signed, events } = build({ kind });
    await updater.check();
    await updater.whenIdle();
    expect(updater.getState()).toMatchObject({ kind, phase: 'available', error: null, progress: null });
    expect(updater.getState().latest.installerBytes).toBe(signed.installer.length);
    expect(downloadPart).not.toHaveBeenCalled();
    // and install does nothing
    await updater.install();
    expect(updater.getState().phase).toBe('available');
    expect(events).toEqual([]);
  });

  it('installOnQuit never starts anything', async () => {
    const { updater, events } = build({ kind: 'portable' });
    await updater.check();
    expect(updater.installOnQuit()).toBeNull();
    expect(events).toEqual([]);
  });
});

describe('check: the signature', () => {
  const unverified = async (options) => {
    const ctx = build(options);
    const state = await ctx.updater.check();
    await ctx.updater.whenIdle();
    expect(state.phase).toBe('error');
    expect(ctx.updater.getState()).toMatchObject({ phase: 'error', error: { code: 'unverified' }, progress: null });
    expect(ctx.updater.getState().latest).toMatchObject({ version: '0.10.1' }); // the release page can still be offered
    expect(ctx.downloadPart).not.toHaveBeenCalled();
    return ctx;
  };

  it('refuses a signature by another key', async () => {
    await unverified({ publicKeyPem: OTHER_KEY.publicKeyPem });
  });

  it('refuses everything without a key', async () => {
    await unverified({ publicKeyPem: null });
  });

  it('refuses a SHA256SUMS.txt that was changed after signing', async () => {
    await unverified({
      mutate: (signed) => {
        const evil = Buffer.from(`${'0'.repeat(64)}  ${INSTALLER}\n`);
        signed.routes.set(downloadUrl('v0.10.1', 'SHA256SUMS.txt'), evil);
      },
    });
  });

  it('refuses a release without a signature, or without a hash list', async () => {
    await unverified({ release: { skip: ['SHA256SUMS.txt.sig'] } });
    await unverified({ release: { skip: ['SHA256SUMS.txt'] } });
  });

  it('refuses a signature that cannot be fetched', async () => {
    await unverified({ mutate: (signed) => signed.routes.delete(downloadUrl('v0.10.1', 'SHA256SUMS.txt.sig')) });
  });

  it('refuses files bigger than 64 KiB', async () => {
    await unverified({
      mutate: (signed) => {
        signed.routes.set(downloadUrl('v0.10.1', 'SHA256SUMS.txt'), Buffer.alloc(64 * 1024 + 1, 0x20));
      },
    });
    await unverified({ mutate: (signed) => signed.routes.set(downloadUrl('v0.10.1', 'SHA256SUMS.txt.sig'), Buffer.alloc(64 * 1024 + 1, 0x41)) });
  });

  it('refuses a signed list with a malformed line', async () => {
    const signed = signedRelease({ privateKey: KEY.privateKey });
    const crypto = await import('node:crypto');
    const sums = Buffer.from(`${sha256(signed.installer)}  ${INSTALLER}\nthis is not a hash line\n`);
    const signature = Buffer.from(`${crypto.sign(null, sums, KEY.privateKey).toString('base64')}\n`);
    await unverified({
      mutate: (release) => {
        release.routes.set(downloadUrl('v0.10.1', 'SHA256SUMS.txt'), sums);
        release.routes.set(downloadUrl('v0.10.1', 'SHA256SUMS.txt.sig'), signature);
      },
    });
  });

  it('reports offline, not unverified, when the network fails while fetching the signature', async () => {
    const ctx = build({ mutate: (signed) => signed.routes.set(downloadUrl('v0.10.1', 'SHA256SUMS.txt.sig'), { throws: new TypeError('fetch failed') }) });
    await ctx.updater.check();
    expect(ctx.updater.getState()).toMatchObject({ phase: 'error', error: { code: 'offline' } });
    expect(ctx.downloadPart).not.toHaveBeenCalled();
  });

  it('works only with a key that is really given: the shipped one does not verify a test signature', async () => {
    const { updater, downloadPart } = build({ omitKey: true });
    await updater.check();
    expect(updater.getState().error).toEqual({ code: 'unverified' });
    expect(downloadPart).not.toHaveBeenCalled();
  });
});

describe('check: the installer must be listed', () => {
  it('reports no_installer when the release has no installer', async () => {
    const { updater, downloadPart } = build({ release: { skip: [INSTALLER] } });
    await updater.check();
    expect(updater.getState()).toMatchObject({ phase: 'error', error: { code: 'no_installer' }, latest: { version: '0.10.1', installerBytes: null } });
    expect(downloadPart).not.toHaveBeenCalled();
  });

  it('reports no_installer when the signed list does not name it', async () => {
    const { updater, downloadPart } = build({ release: { unlisted: [INSTALLER] } });
    await updater.check();
    expect(updater.getState()).toMatchObject({ phase: 'error', error: { code: 'no_installer' } });
    expect(downloadPart).not.toHaveBeenCalled();
  });

  it('wants the installer of this very version', async () => {
    const { updater } = build({ release: { extraFiles: { 'VBLIS-Setup-0.9.0.exe': Buffer.from('old') }, skip: [INSTALLER] } });
    await updater.check();
    expect(updater.getState().error).toEqual({ code: 'no_installer' });
  });
});

describe('check: the size of the runtime packs', () => {
  const manifest = () => makeManifest().raw;

  it('adds up the packs of the variant in use that are not installed yet', async () => {
    const m = makeManifest();
    const base = m.packs.base.key;
    const { updater } = await ready({
      release: { manifest: m.raw },
      runtimeInfo: { variant: 'cpu', installedKeys: new Set([base]), busy: false },
    });
    expect(updater.getState().latest.packsBytes).toBe(1800); // torch-cpu only
  });

  it('is 0 when every pack of the variant is installed already, and counts all of them when none is', async () => {
    const m = makeManifest();
    const all = new Set([m.packs.base.key, m.packs['torch-cpu'].key]);
    const installed = await ready({ release: { manifest: m.raw }, runtimeInfo: { variant: 'cpu', installedKeys: all, busy: false } });
    expect(installed.updater.getState().latest.packsBytes).toBe(0);
    const none = await ready({ release: { manifest: m.raw }, runtimeInfo: { variant: 'cpu', installedKeys: new Set(), busy: false } });
    expect(none.updater.getState().latest.packsBytes).toBe(1200 + 900 + 1800);
  });

  it('is null when no variant is in use, or the new manifest has none like it', async () => {
    const noVariant = await ready({ release: { manifest: manifest() } });
    expect(noVariant.updater.getState().latest.packsBytes).toBeNull();
    const raw = manifest();
    delete raw.variants.dml;
    const unknown = await ready({ release: { manifest: raw }, runtimeInfo: { variant: 'dml', installedKeys: new Set(), busy: false } });
    expect(unknown.updater.getState().latest.packsBytes).toBeNull();
  });

  it('is null, and the update is still offered, when the manifest does not match its hash', async () => {
    const m = makeManifest();
    const ctx = await ready({
      release: { manifest: m.raw },
      runtimeInfo: { variant: 'cpu', installedKeys: new Set(), busy: false },
      mutate: (signed) => signed.routes.set(downloadUrl('v0.10.1', 'runtime-manifest.json'), Buffer.from(JSON.stringify({ ...m.raw, python: 'changed' }))),
    });
    expect(ctx.updater.getState()).toMatchObject({ phase: 'ready', error: null, latest: { version: '0.10.1', packsBytes: null } });
  });

  it.each([
    ['is missing from the release', { skip: ['runtime-manifest.json'] }],
    ['is not in the signed list', { unlisted: ['runtime-manifest.json'] }],
  ])('is null when the manifest %s', async (_label, extra) => {
    const ctx = await ready({
      release: { manifest: manifest(), ...extra },
      runtimeInfo: { variant: 'cpu', installedKeys: new Set(), busy: false },
    });
    expect(ctx.updater.getState().latest.packsBytes).toBeNull();
  });

  it('is null when the manifest is signed but invalid, too big, or the runtime info fails', async () => {
    const invalid = await ready({ release: { manifest: { schema: 2 } }, runtimeInfo: { variant: 'cpu', installedKeys: new Set(), busy: false } });
    expect(invalid.updater.getState().latest.packsBytes).toBeNull();

    const big = await ready({
      release: { extraFiles: {}, manifest: manifest() },
      runtimeInfo: { variant: 'cpu', installedKeys: new Set(), busy: false },
      mutate: (signed) => signed.routes.set(downloadUrl('v0.10.1', 'runtime-manifest.json'), Buffer.alloc(2 * 1024 * 1024 + 1, 0x20)),
    });
    expect(big.updater.getState().latest.packsBytes).toBeNull();

    const throwing = await ready({
      release: { manifest: manifest() },
      getRuntimeInfo: () => {
        throw new Error('no runtime');
      },
    });
    expect(throwing.updater.getState().latest.packsBytes).toBeNull();
  });
});

describe('download failures', () => {
  const failing = (error) => ({ downloadPart: vi.fn(async () => { throw error; }) });

  it.each([
    [new RuntimeError('network', 'x'), 'download_failed'],
    [new RuntimeError('io_error', 'x'), 'download_failed'],
    [new RuntimeError('disk_full', 'x'), 'disk_full'],
    [new RuntimeError('hash_mismatch', 'x'), 'unverified'],
    [new RuntimeError('cancelled', 'x'), 'download_failed'],
    [Object.assign(new Error('no space'), { code: 'ENOSPC' }), 'disk_full'],
    [new Error('something else'), 'download_failed'],
  ])('maps %s to %s and keeps the release', async (error, code) => {
    const { updater } = build(failing(error));
    await updater.check();
    await updater.whenIdle();
    expect(updater.getState()).toMatchObject({ phase: 'error', error: { code }, progress: null, latest: { version: '0.10.1' } });
    // install is not possible, and a new check tries again
    expect((await updater.install()).phase).toBe('error');
  });

  it('tries again on the next check', async () => {
    let fail = true;
    const downloadPart = vi.fn(async ({ part, dir }) => {
      if (fail) throw new RuntimeError('network', 'down');
      return path.join(dir, part.name);
    });
    const { updater } = build({ downloadPart });
    await updater.check();
    await updater.whenIdle();
    expect(updater.getState().error.code).toBe('download_failed');
    fail = false;
    await updater.check();
    await updater.whenIdle();
    expect(updater.getState()).toMatchObject({ phase: 'ready', error: null });
  });
});

describe('install (Restart to update)', () => {
  it('stops the backend, starts the installer with the update switches, then quits', async () => {
    const { updater, events, states } = await ready();
    const state = await updater.install();
    expect(events).toEqual(['stopBackend', ['spawn', path.join(downloadDir, INSTALLER), ['/S', '--updated', '--force-run']], 'quit']);
    expect(state.phase).toBe('installing');
    expect(phasesOf(states).at(-1)).toBe('installing');
  });

  it('only runs once', async () => {
    const { updater, events } = await ready();
    await updater.install();
    await updater.install();
    expect(events.filter((event) => event === 'quit')).toHaveLength(1);
  });

  it.each(['idle', 'available', 'error'])('does nothing in phase %s', async (phase) => {
    const ctx = build(phase === 'available' ? { kind: 'portable' } : phase === 'error' ? { publicKeyPem: null } : {});
    if (phase !== 'idle') await ctx.updater.check();
    expect(ctx.updater.getState().phase).toBe(phase);
    const before = ctx.updater.getState();
    expect(await ctx.updater.install()).toEqual(before);
    expect(ctx.events).toEqual([]);
  });

  it('refuses with busy while the runtime manager is busy, and stays ready', async () => {
    const info = { variant: 'cpu', installedKeys: new Set(), busy: true };
    const { updater, events, states } = await ready({ runtimeInfo: info });
    const state = await updater.install();
    expect(state).toMatchObject({ phase: 'ready', error: { code: 'busy' } });
    expect(events).toEqual([]);
    expect(states.at(-1).error).toEqual({ code: 'busy' });
    // later, when it is free
    info.busy = false;
    expect(await updater.install()).toMatchObject({ phase: 'installing', error: null });
    expect(events).toHaveLength(3);
  });

  it('reports install_failed when the installer cannot start, and quits nothing', async () => {
    const restartBackend = vi.fn(async () => {});
    const { updater, events, spawnInstaller } = await ready({ restartBackend });
    spawnInstaller.mockRejectedValueOnce(Object.assign(new Error('spawn denied'), { code: 'EACCES' }));
    const state = await updater.install();
    expect(state).toMatchObject({ phase: 'error', error: { code: 'install_failed' }, latest: { version: '0.10.1' } });
    expect(events).toEqual(['stopBackend']);
    expect(restartBackend).toHaveBeenCalledTimes(1);
  });

  it('stops the backend, fails to start the installer, then brings the backend back (in that order)', async () => {
    let ctx = null;
    ctx = await ready({
      restartBackend: async () => {
        ctx.events.push('restartBackend');
      },
      spawnInstaller: async (file, args) => {
        ctx.events.push(['spawn-attempt', file, args]);
        throw new Error('spawn denied');
      },
    });
    const state = await ctx.updater.install();
    expect(ctx.events).toEqual(['stopBackend', ['spawn-attempt', path.join(downloadDir, INSTALLER), ['/S', '--updated', '--force-run']], 'restartBackend']);
    expect(state.error).toEqual({ code: 'install_failed' });
    expect(ctx.events).not.toContain('quit');
  });

  it('survives a failing restartBackend', async () => {
    const { updater, spawnInstaller } = await ready({
      restartBackend: async () => {
        throw new Error('cannot restart');
      },
    });
    spawnInstaller.mockRejectedValueOnce(new Error('nope'));
    expect((await updater.install()).error).toEqual({ code: 'install_failed' });
  });

  it('reports install_failed when the backend cannot be stopped', async () => {
    const { updater, spawnInstaller } = await ready({
      stopBackend: async () => {
        throw new Error('stuck');
      },
    });
    expect((await updater.install()).error).toEqual({ code: 'install_failed' });
    expect(spawnInstaller).not.toHaveBeenCalled();
  });

  it('can check and fetch the installer again after a failed start', async () => {
    const { updater, spawnInstaller } = await ready();
    spawnInstaller.mockRejectedValueOnce(new Error('nope'));
    await updater.install();
    await updater.check();
    await updater.whenIdle();
    expect(updater.getState().phase).toBe('ready');
  });
});

describe('the installer is checked again right before it starts', () => {
  const installerFile = () => path.join(downloadDir, INSTALLER);

  it('install(): a file changed after the download is refused before the backend is stopped, and deleted', async () => {
    const { updater, events, spawnInstaller, states } = await ready();
    const bytes = fs.readFileSync(installerFile());
    bytes[0] ^= 1; // same size, one bit different
    fs.writeFileSync(installerFile(), bytes);
    const state = await updater.install();
    expect(state).toMatchObject({ phase: 'error', error: { code: 'unverified' }, progress: null, latest: { version: '0.10.1' } });
    expect(events).toEqual([]); // no stopBackend, no spawn, no quit
    expect(spawnInstaller).not.toHaveBeenCalled();
    expect(fs.existsSync(installerFile())).toBe(false);
    expect(states.at(-1).phase).toBe('error');
    // nothing is left to install
    expect((await updater.install()).phase).toBe('error');
    expect(updater.installOnQuit()).toBeNull();
  });

  it('install(): a file that was truncated, replaced or removed is refused as well', async () => {
    for (const damage of [
      (file) => fs.writeFileSync(file, 'short'),
      (file) => fs.appendFileSync(file, 'more'),
      (file) => fs.rmSync(file),
    ]) {
      const { updater, events } = await ready();
      damage(installerFile());
      expect((await updater.install()).error).toEqual({ code: 'unverified' });
      expect(events).toEqual([]);
      fs.rmSync(installerFile(), { force: true });
    }
  });

  it('install(): an untouched file is accepted', async () => {
    const { updater, events } = await ready();
    expect((await updater.install()).phase).toBe('installing');
    expect(events).toHaveLength(3);
  });

  it('install(): a failing delete does not matter', async () => {
    const { updater, events } = await ready({ fs: { ...fs, promises: { ...fs.promises, rm: async () => { throw new Error('locked'); } } } });
    fs.appendFileSync(installerFile(), 'x');
    expect((await updater.install()).error).toEqual({ code: 'unverified' });
    expect(events).toEqual([]);
  });

  it('installOnQuit(): a changed file is not started, the promise resolves false and the quit goes on', async () => {
    const { updater, events, spawnInstaller } = await ready();
    fs.appendFileSync(installerFile(), 'x');
    await expect(updater.installOnQuit()).resolves.toBe(false);
    expect(events).toEqual([]);
    expect(spawnInstaller).not.toHaveBeenCalled();
    expect(updater.getState()).toMatchObject({ phase: 'error', error: { code: 'unverified' } });
    expect(fs.existsSync(installerFile())).toBe(false);
    expect(updater.installOnQuit()).toBeNull();
  });

  it('installOnQuit(): an untouched file is started and the promise resolves true', async () => {
    const { updater, events } = await ready();
    await expect(updater.installOnQuit()).resolves.toBe(true);
    expect(events).toEqual(['stopBackend', ['spawn', installerFile(), ['/S', '--updated']]]);
  });

  it('dry run checks the file too', async () => {
    const { updater } = await ready({ kind: 'dry-run' });
    fs.appendFileSync(installerFile(), 'x');
    expect((await updater.install()).error).toEqual({ code: 'unverified' });
  });
});

describe('dry run', () => {
  it('logs the command and never stops, spawns or quits', async () => {
    const logger = { ...quiet, log: vi.fn() };
    const { updater, events, spawnInstaller } = await ready({ kind: 'dry-run', logger });
    const state = await updater.install();
    expect(state.phase).toBe('installing');
    expect(events).toEqual([]);
    expect(spawnInstaller).not.toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledTimes(1);
    expect(logger.log.mock.calls[0][0]).toContain(path.join(downloadDir, INSTALLER));
    expect(logger.log.mock.calls[0][0]).toContain('/S --updated --force-run');
  });

  it('does nothing on quit either', async () => {
    const { updater, events } = await ready({ kind: 'dry-run' });
    expect(updater.installOnQuit()).toBeNull();
    expect(events).toEqual([]);
  });
});

describe('installOnQuit', () => {
  it('is null unless an installer is ready', async () => {
    const { updater } = build();
    expect(updater.installOnQuit()).toBeNull();
    await updater.check();
    await updater.whenIdle();
    expect(typeof updater.installOnQuit()?.then).toBe('function');
  });

  it('stops the backend, then starts the installer without --force-run', async () => {
    const { updater, events } = await ready();
    await updater.installOnQuit();
    expect(events).toEqual(['stopBackend', ['spawn', path.join(downloadDir, INSTALLER), ['/S', '--updated']]]);
    expect(events).not.toContain('quit');
  });

  it('only runs once', async () => {
    const { updater, events } = await ready();
    const first = updater.installOnQuit();
    expect(updater.installOnQuit()).toBeNull();
    await first;
    expect(updater.installOnQuit()).toBeNull();
    expect(events.filter((event) => event === 'stopBackend')).toHaveLength(1);
  });

  it('keeps install() from starting a second installer', async () => {
    const { updater, spawnInstaller } = await ready();
    const pending = updater.installOnQuit();
    expect((await updater.install()).phase).toBe('installing');
    await pending;
    expect(spawnInstaller).toHaveBeenCalledTimes(1);
  });

  it('is null after install() started', async () => {
    const { updater } = await ready();
    await updater.install();
    expect(updater.installOnQuit()).toBeNull();
  });

  it('rejects when the installer cannot start, so the caller can log it', async () => {
    const { updater, spawnInstaller } = await ready();
    spawnInstaller.mockRejectedValueOnce(new Error('denied'));
    await expect(updater.installOnQuit()).rejects.toThrow('denied');
  });
});

describe('cleanup', () => {
  const touch = (name, dir = downloadDir) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, name), 'x');
  };

  it('deletes installers of this version and older, with their partial and meta files, and nothing else', async () => {
    const old = ['VBLIS-Setup-0.9.2.exe', 'VBLIS-Setup-0.9.2.exe.partial', 'VBLIS-Setup-0.9.2.exe.json', 'VBLIS-Setup-0.10.0.exe', 'VBLIS-Setup-0.10.0.exe.json', 'VBLIS-Setup-0.10.0-rc.1.exe.partial'];
    const keep = ['VBLIS-Setup-0.10.1.exe', 'VBLIS-Setup-0.10.1.exe.partial', 'VBLIS-Setup-0.10.1.exe.json', 'VBLIS-Setup-0.10.1-rc.1.exe', 'VBLIS-Setup-1.0.0.exe', 'notes.txt', 'VBLIS-Setup-latest.exe', 'VBLIS-Setup-0.9.2.exe.bak', 'other-0.9.2.exe'];
    for (const name of [...old, ...keep]) touch(name);
    fs.mkdirSync(path.join(downloadDir, 'VBLIS-Setup-0.1.0.exe')); // a folder is never touched
    touch('inner.txt', path.join(downloadDir, 'VBLIS-Setup-0.1.0.exe'));
    touch('VBLIS-Setup-0.1.0.exe', root); // outside the downloads folder
    touch('VBLIS-Setup-0.1.0.exe', path.join(root, 'updates-sibling'));

    const { updater } = build();
    await updater.cleanup();

    for (const name of old) expect(fs.existsSync(path.join(downloadDir, name)), name).toBe(false);
    for (const name of keep) expect(fs.existsSync(path.join(downloadDir, name)), name).toBe(true);
    expect(fs.existsSync(path.join(downloadDir, 'VBLIS-Setup-0.1.0.exe', 'inner.txt'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'VBLIS-Setup-0.1.0.exe'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'updates-sibling', 'VBLIS-Setup-0.1.0.exe'))).toBe(true);
  });

  it('is fine without a folder, and without a download folder at all', async () => {
    await expect(build().updater.cleanup()).resolves.toBeUndefined();
    await expect(build({ downloadDir: null }).updater.cleanup()).resolves.toBeUndefined();
  });

  it('keeps a pre-release installer of a later version, removes the one of a final that is now installed', async () => {
    touch('VBLIS-Setup-0.10.1-rc.2.exe');
    touch('VBLIS-Setup-0.10.1.exe');
    const { updater } = build({ current: '0.10.1' });
    await updater.cleanup();
    expect(fs.existsSync(path.join(downloadDir, 'VBLIS-Setup-0.10.1-rc.2.exe'))).toBe(false); // rc.2 < 0.10.1
    expect(fs.existsSync(path.join(downloadDir, 'VBLIS-Setup-0.10.1.exe'))).toBe(false);
  });

  it('goes on when one file cannot be deleted', async () => {
    touch('VBLIS-Setup-0.9.0.exe');
    touch('VBLIS-Setup-0.9.1.exe');
    const real = fs.promises.rm;
    const rm = vi.fn(async (file, options) => {
      if (file.endsWith('0.9.0.exe')) throw new Error('locked');
      return real(file, options);
    });
    const { updater } = build({ fs: { promises: { readdir: fs.promises.readdir, rm } } });
    await updater.cleanup();
    expect(fs.existsSync(path.join(downloadDir, 'VBLIS-Setup-0.9.1.exe'))).toBe(false);
  });
});

describe('the release page', () => {
  it('opens the page of the release, or the release list before anything was found', async () => {
    const ctx = build();
    await ctx.updater.openReleasePage();
    expect(ctx.openExternal).toHaveBeenLastCalledWith(RELEASES_PAGE);
    await ctx.updater.check();
    await ctx.updater.whenIdle();
    expect(await ctx.updater.openReleasePage()).toBe(true);
    expect(ctx.openExternal).toHaveBeenLastCalledWith(`https://github.com/${REPO}/releases/tag/v0.10.1`);
  });

  it('opens the list when the release page of the entry is not on the repository', async () => {
    const signed = signedRelease({ privateKey: KEY.privateKey });
    signed.entry.html_url = 'https://evil.example/phish';
    const ctx = build({ list: [signed.entry], publicKeyPem: null });
    await ctx.updater.check();
    expect(ctx.updater.getState().error.code).toBe('unverified');
    await ctx.updater.openReleasePage();
    expect(ctx.openExternal).toHaveBeenLastCalledWith(RELEASES_PAGE);
  });

  it('answers false when the browser cannot be opened', async () => {
    const ctx = build({
      openExternal: async () => {
        throw new Error('no browser');
      },
    });
    expect(await ctx.updater.openReleasePage()).toBe(false);
  });
});

describe('with the real downloadPart: reuse of a file from an earlier session', () => {
  async function session(extra = {}) {
    const signed = signedRelease({ privateKey: KEY.privateKey, ...extra });
    const fetchFn = fetchFor([signed.entry], signed);
    const { downloadPart } = await import('../runtime/download.js');
    const updater = createUpdater({
      currentVersion: '0.10.0',
      kind: 'installer',
      fetch: fetchFn,
      downloadDir,
      publicKeyPem: KEY.publicKeyPem,
      spawnInstaller: async () => true,
      downloadPart: (args) => downloadPart({ ...args, backoffMs: [], stallMs: 60_000 }),
      now: () => NOW,
      logger: quiet,
      stateIntervalMs: 0,
    });
    updaters.push(updater);
    return { updater, fetchFn, signed };
  }
  const installerRequests = (fetchFn) => fetchFn.calls.filter((url) => url === downloadUrl('v0.10.1', INSTALLER));

  it('downloads once, and a later session reuses the verified file without asking for it again', async () => {
    const first = await session();
    await first.updater.check();
    await first.updater.whenIdle();
    expect(first.updater.getState().phase).toBe('ready');
    expect(installerRequests(first.fetchFn)).toHaveLength(1);
    expect(fs.readFileSync(path.join(downloadDir, INSTALLER)).equals(first.signed.installer)).toBe(true);
    expect(fs.existsSync(path.join(downloadDir, `${INSTALLER}.partial`))).toBe(false);

    const second = await session();
    await second.updater.check();
    await second.updater.whenIdle();
    expect(second.updater.getState().phase).toBe('ready');
    expect(installerRequests(second.fetchFn)).toHaveLength(0);
  });

  it('downloads again when the file on disk is damaged', async () => {
    const first = await session();
    await first.updater.check();
    await first.updater.whenIdle();
    fs.writeFileSync(path.join(downloadDir, INSTALLER), Buffer.alloc(first.signed.installer.length, 0x41));

    const second = await session();
    await second.updater.check();
    await second.updater.whenIdle();
    expect(second.updater.getState().phase).toBe('ready');
    expect(installerRequests(second.fetchFn)).toHaveLength(1);
    expect(fs.readFileSync(path.join(downloadDir, INSTALLER)).equals(second.signed.installer)).toBe(true);
  });

  it('refuses a download that does not match the signed hash (unverified) and leaves nothing behind', async () => {
    const ctx = await session();
    const url = downloadUrl('v0.10.1', INSTALLER);
    ctx.fetchFn.routes.set(url, Buffer.alloc(ctx.signed.installer.length, 0x42)); // right size, wrong bytes
    await ctx.updater.check();
    await ctx.updater.whenIdle();
    expect(ctx.updater.getState()).toMatchObject({ phase: 'error', error: { code: 'unverified' }, latest: { version: '0.10.1' } });
    expect(fs.existsSync(path.join(downloadDir, INSTALLER))).toBe(false);
    expect(fs.existsSync(path.join(downloadDir, `${INSTALLER}.partial`))).toBe(false);
    expect((await ctx.updater.install()).phase).toBe('error');
  });
});

describe('what a hostile release list cannot do', () => {
  it('never downloads from an address that is not the release download address', async () => {
    const signed = signedRelease({ privateKey: KEY.privateKey });
    signed.entry.assets = signed.entry.assets.map((asset) => (asset.name === INSTALLER ? { ...asset, browser_download_url: 'https://evil.example/installer.exe' } : asset));
    const ctx = build({ list: [signed.entry] });
    await ctx.updater.check();
    expect(ctx.updater.getState()).toMatchObject({ phase: 'error', error: { code: 'no_installer' } });
    expect(ctx.downloadPart).not.toHaveBeenCalled();
    expect(ctx.fetchFn.calls.some((url) => url.includes('evil.example'))).toBe(false);
  });

  it('does not trust a release list that names a greater version without assets', async () => {
    const list = [releaseEntry({ tag: 'v9.9.9', files: {} })];
    const ctx = build({ list });
    await ctx.updater.check();
    expect(ctx.updater.getState()).toMatchObject({ phase: 'error', error: { code: 'unverified' }, latest: { version: '9.9.9' } });
  });
});
