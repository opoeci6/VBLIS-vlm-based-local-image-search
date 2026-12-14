// @vitest-environment node
// The whole flow against a local HTTP server, a Node stand-in for the extractor and a Node stand-in
// for the backend (see test-helpers.js). No Electron.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeManager } from './manager.js';
import { validateManifest } from './manifest.js';
import { createFakePython, makeManifest, makeTempDir, noSleep, removeTempDir, routesFor, startServer } from './test-helpers.js';

const quiet = { log() {}, error() {}, warn() {} };

const LAPTOP_GPUS = {
  gpuDevice: [
    { vendorId: 0x8086, deviceString: 'Intel(R) Iris(R) Xe Graphics', driverVersion: '32.0.101.7088', active: false },
    { vendorId: 0x10de, deviceString: 'NVIDIA GeForce RTX 3060 Laptop GPU', driverVersion: '32.0.16.1714', active: true },
  ],
};
const SMI_LAPTOP = 'NVIDIA GeForce RTX 3060 Laptop GPU, 617.14, 8.6\n';

let root;
let dataDir;
let runtime;
let servers;
let managers;
let fake;
let m; // the manifest data (raw + packs)

// Nothing here may depend on the speed of the machine (CI runners are slow, and a developer's PC may
// run other test runs at the same time): long waits, long timeouts, and a stall timeout that only a
// real stall reaches. A flow that really fails is reported by its own assertion long before 30 s.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const waitFor = async (check, timeoutMs = 30_000, info = () => '') => {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting ${info()}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

// A server that sends `bytes` of a part and then goes quiet: waits until the manager has seen them
const waitForBytes = (manager, server, bytes) =>
  waitFor(
    () => manager.getState().progress?.bytesDone === bytes,
    30_000,
    () => JSON.stringify({ state: { ...manager.getState(), variants: undefined, recommended: undefined }, requests: server.requests }),
  );

async function newServer(routes) {
  const server = await startServer(routes);
  servers.push(server);
  return server;
}

// Builds a manager over a temp data folder. Extra options go to createRuntimeManager.
async function create({ server, config = {}, ...extra } = {}) {
  const baseEnv = { ...process.env };
  delete baseEnv.SESSIONNAME;
  delete baseEnv.VBLIS_RUNTIME_BASE_URL;
  const manager = createRuntimeManager({
    config: { manifest: validateManifest(m.raw), error: null, pythonPath: process.execPath, apiDir: path.join(root, 'api'), webDir: null, dataDir, ...config },
    apiToken: 'secret-token',
    settingsFile: path.join(root, 'userData', 'runtime-settings.json'),
    env: baseEnv,
    fetch: (url, init) => fetch(url, init),
    spawn: fake.spawn,
    execFile: (file, args, options, callback) => callback(null, SMI_LAPTOP),
    getGPUInfo: async () => LAPTOP_GPUS,
    release: '10.0.19044',
    waitPortFree: async () => true,
    cleanupDelayMs: 0,
    stateIntervalMs: 0,
    stallMs: 60_000,
    backoffMs: [0, 0, 0, 0, 0],
    progressIntervalMs: 0,
    sleep: noSleep,
    console: quiet,
    pickFiles: async () => null,
    startReason: async () => null,
    getSmartAppControl: async () => null,
    ...extra,
  });
  managers.push(manager);
  const states = [];
  manager.subscribe((state) => states.push(state));
  return { manager, states, server };
}

const idle = (manager) => manager.whenIdle();
const phases = (states) => states.map((state) => state.phase).filter((phase, index, all) => phase !== all[index - 1]);
const backendEnv = () => JSON.parse(fs.readFileSync(path.join(dataDir, 'backend-env.json'), 'utf8'));

beforeEach(async () => {
  root = makeTempDir();
  dataDir = path.join(root, 'data');
  runtime = path.join(dataDir, 'runtime');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(root, 'api'));
  servers = [];
  managers = [];
  fake = createFakePython();
  m = makeManifest();
});

afterEach(async () => {
  for (const manager of managers) manager.shutdown();
  await waitFor(() => managers.every((manager) => !manager.isBackendRunning()), 10_000).catch(() => {});
  await Promise.all(servers.map((server) => server.close()));
  await new Promise((resolve) => setTimeout(resolve, 50));
  removeTempDir(root);
});

// A server with every part, and the manifest pointing at it
async function withServer() {
  const server = await newServer(routesFor(m.packs));
  m.raw.base_url = server.base;
  return server;
}

async function installCpu(extra) {
  const server = await withServer();
  const ctx = await create({ server, ...extra });
  await ctx.manager.start();
  await ctx.manager.install('cpu');
  await idle(ctx.manager);
  // the helper itself says why when the install did not end in a started backend
  const state = ctx.manager.getState();
  expect(['running', 'backend-exited'], `install ended in ${state.phase}: ${JSON.stringify(state.error)} ${JSON.stringify(server.requests)}`).toContain(state.phase);
  return ctx;
}

describe('start', () => {
  it('shows no_manifest when the build has none', async () => {
    const { manager } = await create({ config: { manifest: null, error: { code: 'no_manifest', detail: 'no manifest' } } });
    await manager.start();
    expect(manager.getState()).toMatchObject({ schema: 1, phase: 'error', error: { code: 'no_manifest' }, variants: {}, releasePage: '' });
  });

  it('asks for setup when nothing is installed, with the recommendation and the sizes', async () => {
    const server = await withServer();
    const { manager } = await create({ server });
    await manager.start();
    expect(manager.getState()).toEqual({
      schema: 1,
      phase: 'needs-setup',
      variant: null,
      target: null,
      recommended: {
        variant: 'cuda',
        reason: 'nvidia_ok',
        gpus: [
          { name: 'Intel(R) Iris(R) Xe Graphics', vendor: 'intel', driver: '32.0.101.7088', computeCapability: null },
          { name: 'NVIDIA GeForce RTX 3060 Laptop GPU', vendor: 'nvidia', driver: '617.14', computeCapability: 8.6 },
        ],
      },
      variants: {
        cuda: { engine: 'torch', downloadBytes: 1200 + 900 + 2600, unpackedBytes: 5000 + 9000, installed: false },
        cpu: { engine: 'torch', downloadBytes: 1200 + 900 + 1800, unpackedBytes: 5000 + 6000, installed: false },
        dml: { engine: 'onnx', downloadBytes: 1200 + 900 + 1100, unpackedBytes: 5000 + 3000, installed: false },
      },
      progress: null,
      error: null,
      exit: null,
      missingParts: null,
      downloadSource: { kind: 'github', url: null, baseUrl: server.base },
      releasePage: 'https://github.com/example/example/releases/tag/runtime-packs',
      diskFreeBytes: expect.any(Number),
      installedPacksBytes: 0,
      backendRunning: false,
      switching: null,
    });
    expect(fake.calls).toHaveLength(0); // no backend, nothing extracted
  });

  it('falls back to the CPU when the hardware can not be read', async () => {
    const { manager } = await create({
      getGPUInfo: async () => {
        throw new Error('no gpu process');
      },
      execFile: (file, args, options, callback) => callback(new Error('missing')),
    });
    await manager.start();
    expect(manager.getState().recommended).toMatchObject({ variant: 'cpu', reason: 'no_gpu' });
  });

  it('recommends a variant the manifest has', async () => {
    delete m.raw.variants.cuda;
    const { manager } = await create();
    await manager.start();
    expect(manager.getState().recommended.variant).toBe('cpu');
    expect(Object.keys(manager.getState().variants)).toEqual(['cpu', 'dml']);
  });

  it('refuses a bundled Python that is not there', async () => {
    const { manager } = await create({ config: { pythonPath: path.join(root, 'no-python.exe') } });
    await manager.start();
    expect(manager.getState()).toMatchObject({ phase: 'error', error: { code: 'python_missing' } });
  });

  it('removes .tmp and .trash leftovers at start', async () => {
    fs.mkdirSync(path.join(runtime, '.tmp-abc-1'), { recursive: true });
    fs.mkdirSync(path.join(runtime, '.trash-2'), { recursive: true });
    const { manager } = await create();
    await manager.start();
    expect(fs.readdirSync(runtime)).toEqual([]);
  });
});

describe('install', () => {
  it('downloads, extracts, writes current.json last and starts the backend', async () => {
    const server = await withServer();
    const { manager, states } = await create({ server });
    await manager.start();
    const promise = manager.install('cpu');
    expect(manager.getState().target).toBe('cpu'); // set at once, the flow runs in the background
    await promise;
    await idle(manager);

    expect(phases(states)).toEqual(['checking', 'needs-setup', 'downloading', 'extracting', 'running']);
    const download = states.filter((state) => state.phase === 'downloading' && state.progress?.bytesDone > 0).at(-1);
    expect(download.progress).toMatchObject({ bytesTotal: 1200 + 900 + 1800, step: 'download' });
    expect(['base', 'torch-cpu']).toContain(download.progress.packKind);
    const extract = states.filter((state) => state.phase === 'extracting' && state.progress);
    expect(extract.at(-1).progress).toMatchObject({ step: 'extract', bytesTotal: 5000 + 6000 });
    expect(extract.map((state) => state.progress.packKind)).toEqual(expect.arrayContaining(['base', 'torch-cpu']));

    const state = manager.getState();
    expect(state).toMatchObject({ phase: 'running', variant: 'cpu', target: null, progress: null, error: null, backendRunning: true, installedPacksBytes: 11000 });
    expect(state.variants.cpu).toMatchObject({ installed: true, downloadBytes: 0 });
    expect(state.variants.cuda).toMatchObject({ installed: false, downloadBytes: 2600 }); // the base pack is there
    expect(state.variants.dml).toMatchObject({ installed: false, downloadBytes: 1100 });

    const current = JSON.parse(fs.readFileSync(path.join(runtime, 'current.json'), 'utf8'));
    expect(current).toMatchObject({ schema: 1, variant: 'cpu', engine: 'torch' });
    expect(current.packs.map((pack) => pack.dir)).toEqual([m.packs.base.key, m.packs['torch-cpu'].key]);
    expect(fs.readdirSync(runtime).sort()).toEqual(['current.json', m.packs.base.key, m.packs['torch-cpu'].key].sort()); // downloads are gone

    await waitFor(() => fs.existsSync(path.join(dataDir, 'backend-env.json')));
    expect(backendEnv()).toMatchObject({
      VBLIS_RUNTIME_DIR: runtime,
      VBLIS_PACKS: `${m.packs.base.key};${m.packs['torch-cpu'].key}`, // folder names: the boot script reads kind and id from them
      VBLIS_PACK_IDS: null,
      VBLIS_ENGINE: 'torch',
      VBLIS_RUNTIME_VARIANT: 'cpu',
      VBLIS_API_TOKEN: 'secret-token',
      VBLIS_EXIT_WITH_PARENT: '1',
      VBLIS_DATA_DIR: dataDir,
      argv: [],
    });
    expect(backendEnv().cwd.toLowerCase()).toBe(path.join(root, 'api').toLowerCase());
  });

  it('starts straight away on the next launch (quick check) without a request', async () => {
    const { server, manager } = await installCpu();
    manager.shutdown();
    await waitFor(() => !manager.isBackendRunning());
    const before = server.requests.length;
    const second = await create({ server });
    await second.manager.start();
    expect(second.manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', backendRunning: true });
    expect(second.manager.getState().variants.cpu.installed).toBe(true);
    expect(server.requests).toHaveLength(before);
  });

  it('asks for setup again when a pack changed on disk, and repairs it by installing', async () => {
    const { server, manager } = await installCpu();
    manager.shutdown();
    await waitFor(() => !manager.isBackendRunning());
    fs.rmSync(path.join(runtime, m.packs['torch-cpu'].key, 'data.bin'));
    const second = await create({ server });
    await second.manager.start();
    expect(second.manager.getState()).toMatchObject({ phase: 'needs-setup', variant: null });
    expect(second.manager.getState().variants.cpu.installed).toBe(false);
    await second.manager.install('cpu');
    await idle(second.manager);
    expect(second.manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu' });
    // only the damaged pack was downloaded again
    expect(server.requests.filter((request) => request.path.includes(m.packs.base.id))).toHaveLength(2); // once at the first install, not again
    expect(server.requests.filter((request) => request.path.includes(m.packs['torch-cpu'].id))).toHaveLength(2);
  });

  it('ignores commands while a job runs, and rejects an unknown variant', async () => {
    const server = await withServer();
    server.routes[`/${m.packs.base.parts[0].name}`].plan.push({ stallAfter: 100 });
    const { manager } = await create({ server, stallMs: 60_000 });
    await manager.start();
    await expect(manager.install('gpu')).rejects.toThrow(/Unknown variant/);
    await manager.install('cpu');
    await waitForBytes(manager, server, 100);
    await manager.install('dml'); // ignored
    expect(manager.getState().target).toBe('cpu');
    await manager.repair(); // ignored
    expect(manager.getState().phase).toBe('downloading');
    manager.cancel();
    await idle(manager);
  });

  it('can be cancelled, goes back to setup without an error, and resumes later', async () => {
    const server = await withServer();
    const first = m.packs.base.parts[0];
    server.routes[`/${first.name}`].plan.push({ stallAfter: 700 });
    const { manager } = await create({ server, stallMs: 60_000 });
    await manager.start();
    await manager.install('cpu');
    await waitForBytes(manager, server, 700);
    manager.cancel();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'needs-setup', error: null, target: null, progress: null, variant: null });
    expect(fs.existsSync(path.join(runtime, 'downloads', `${first.name}.partial`))).toBe(true);

    await manager.install('cpu');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu' });
    const resumed = server.requests.filter((request) => request.path === `/${first.name}`).at(-1);
    expect(resumed.range).toBe('bytes=700-');
  });

  it('shows "network" after the retries, keeps the target, and Retry finishes the job', async () => {
    const server = await withServer();
    const first = m.packs.base.parts[0];
    server.routes[`/${first.name}`].plan.push(...Array.from({ length: 6 }, () => ({ status: 503 }))); // the first try and the five retries
    const { manager } = await create({ server });
    await manager.start();
    await manager.install('cpu');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'error', error: { code: 'network' }, target: 'cpu', variant: null });
    await manager.retry();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', error: null });
  });

  it('shows hash_mismatch for wrong bytes', async () => {
    const server = await withServer();
    server.routes[`/${m.packs['torch-cpu'].parts[0].name}`].plan.push({ garbage: true });
    const { manager } = await create({ server });
    await manager.start();
    await manager.install('cpu');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'error', error: { code: 'hash_mismatch' } });
    await manager.retry();
    await idle(manager);
    expect(manager.getState().phase).toBe('running');
  });

  it('shows disk_full before downloading anything', async () => {
    const server = await withServer();
    const { manager } = await create({ server, statfs: async () => ({ bavail: 1, bsize: 1000 }) });
    await manager.start();
    expect(manager.getState().diskFreeBytes).toBe(1000);
    await manager.install('cpu');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'error', error: { code: 'disk_full' } });
    expect(server.requests).toHaveLength(0);
  });

  it.each([
    ['fail:4:corrupt_archive', 'corrupt_archive'],
    ['fail:5:unsafe_member', 'unsafe_member'],
    ['fail:6:too_large', 'too_large'],
    ['fail:7:path_too_long', 'path_too_long'],
    ['fail:8:marker_mismatch', 'marker_mismatch'],
    ['fail:9:io_error', 'io_error'],
  ])('shows %s when the extraction fails, and Retry extracts again without downloading again', async (mode, code) => {
    const server = await withServer();
    fake.extractMode = mode;
    const { manager } = await create({ server });
    await manager.start();
    await manager.install('cpu');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'error', error: { code }, target: 'cpu' });
    expect(fs.readdirSync(runtime).filter((name) => name.startsWith('.tmp-'))).toEqual([]);
    expect(fs.existsSync(path.join(runtime, 'current.json'))).toBe(false);
    const requests = server.requests.length;
    fake.extractMode = 'ok';
    await manager.retry();
    await idle(manager);
    expect(manager.getState().phase).toBe('running');
    expect(server.requests.length).toBe(requests);
  });
});

describe('switching variants while the app runs', () => {
  it('downloads only what is missing, keeps the app usable meanwhile, then restarts the backend', async () => {
    const { server, manager, states } = await installCpu();
    await waitFor(() => fs.existsSync(path.join(dataDir, 'backend-env.json')));
    const before = server.requests.length;
    await manager.switchVariant('dml');
    await idle(manager);

    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'dml', target: null, backendRunning: true });
    const during = states.filter((state) => state.phase === 'downloading' && state.variant === 'cpu');
    expect(during.length).toBeGreaterThan(0);
    expect(during.every((state) => state.backendRunning)).toBe(true);
    expect(server.requests.slice(before).map((request) => request.path.slice(1))).toEqual(m.packs['ort-dml'].parts.map((part) => part.name));
    await waitFor(() => JSON.parse(fs.readFileSync(path.join(dataDir, 'backend-env.json'), 'utf8')).VBLIS_ENGINE === 'onnx');
    expect(backendEnv()).toMatchObject({ VBLIS_RUNTIME_VARIANT: 'dml', VBLIS_PACKS: `${m.packs.base.key};${m.packs['ort-dml'].key}`, VBLIS_PACK_IDS: null });
    expect(manager.getState().variants.cpu.installed).toBe(true); // stays until removed
  });

  it('does nothing for the variant that already runs', async () => {
    const { server, manager } = await installCpu();
    const before = server.requests.length;
    await manager.switchVariant('cpu');
    expect(manager.getState().phase).toBe('running');
    expect(server.requests).toHaveLength(before);
  });

  it('a failed switch leaves the app running on its variant, with the error', async () => {
    const { server, manager } = await installCpu();
    server.routes[`/${m.packs['ort-dml'].parts[0].name}`].plan.push({ status: 404 });
    await manager.switchVariant('dml');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', backendRunning: true, error: { code: 'network' }, target: null });
    expect(manager.isBackendRunning()).toBe(true);
  });

  it('cancelling a switch leaves the app running', async () => {
    const { server, manager } = await installCpu();
    server.routes[`/${m.packs['ort-dml'].parts[0].name}`].plan.push({ stallAfter: 300 });
    const second = manager;
    await second.switchVariant('dml');
    await waitForBytes(second, server, 300);
    second.cancel();
    await idle(second);
    expect(second.getState()).toMatchObject({ phase: 'running', variant: 'cpu', error: null, backendRunning: true });
  });
});

describe('the switch screen (state.switching)', () => {
  const switchingStates = (states) => states.filter((state) => state.switching);

  // CPU is installed and running, the DirectML pack is on disk too (so switching to either needs no download);
  // `open` says whether the backend's port accepts connections
  async function installedBoth(extra = {}) {
    const ports = { open: true, probes: 0, atStop: [], failStop: false };
    const ref = {};
    const ctx = await installCpu({
      isPortOpen: async () => {
        ports.probes += 1;
        return ports.open;
      },
      waitPortFree: async () => {
        if (ports.failStop) throw new Error('the port stays busy');
        ports.atStop.push(ref.manager?.getState().switching ?? null);
        return true;
      },
      switchPollMs: 5,
      ...extra,
    });
    ref.manager = ctx.manager;
    await ctx.manager.switchVariant('dml');
    await idle(ctx.manager);
    expect(ctx.manager.getState()).toMatchObject({ phase: 'running', variant: 'dml', switching: null });
    ports.probes = 0;
    ports.atStop.length = 0;
    ctx.states.length = 0;
    return { ...ctx, ports };
  }

  it('is set before the old backend stops and cleared once the new one answers, with no download', async () => {
    const { server, manager, states, ports } = await installedBoth();
    const requests = server.requests.length;
    ports.open = false;
    await manager.switchVariant('cpu');
    await waitFor(() => ports.probes >= 2);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', backendRunning: true, switching: { variant: 'cpu', restart: false } });
    // the first state with the field still has the old engine, running
    expect(switchingStates(states)[0]).toMatchObject({ variant: 'dml', backendRunning: true, switching: { variant: 'cpu', restart: false } });
    expect(ports.atStop).toEqual([{ variant: 'cpu', restart: false }]);

    ports.open = true;
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', backendRunning: true, switching: null });
    expect(states.at(-1).switching).toBeNull();
    expect(server.requests).toHaveLength(requests);
    expect(states.filter((state) => state.switching).every((state) => state.phase !== 'error')).toBe(true);
  });

  it('is cleared when the new backend exits at once, and the stopped screen follows as before', async () => {
    const { manager, states, ports } = await installedBoth();
    ports.open = false;
    fake.backendMode = 'exit:1';
    await manager.switchVariant('cpu');
    await idle(manager);
    await waitFor(() => manager.getState().phase === 'backend-exited');
    expect(manager.getState()).toMatchObject({ phase: 'backend-exited', backendRunning: false, switching: null, error: { code: 'backend_exited' }, exit: { code: 1 } });
    expect(switchingStates(states).length).toBeGreaterThan(0);
    expect(states.at(-1).switching).toBeNull();

    // a restart from the stopped engine replaces nothing that ran: no layer
    const seen = switchingStates(states).length;
    fake.backendMode = 'run';
    ports.open = true;
    await manager.restartBackend();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', backendRunning: true });
    expect(switchingStates(states)).toHaveLength(seen);
  });

  it('is cleared after the time limit when the port never answers', async () => {
    const { manager, states, ports } = await installedBoth({ switchWaitMs: 150 });
    ports.open = false;
    await manager.switchVariant('cpu');
    await idle(manager);
    expect(ports.probes).toBeGreaterThan(1);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', backendRunning: true, switching: null });
    expect(switchingStates(states).length).toBeGreaterThan(0);
    expect(states.at(-1).switching).toBeNull();
  });

  it('is not set on the first install or on a normal start', async () => {
    const probe = vi.fn(async () => false);
    const { manager, states } = await installCpu({ isPortOpen: probe });
    expect(switchingStates(states)).toHaveLength(0);
    manager.shutdown();
    await waitFor(() => !manager.isBackendRunning());

    const second = await create({ isPortOpen: probe });
    await second.manager.start();
    await waitFor(() => second.manager.getState().phase === 'running');
    expect(switchingStates(second.states)).toHaveLength(0);
    expect(probe).not.toHaveBeenCalled();
  });

  it('calls a repair of the running variant a restart', async () => {
    const { manager, states, ports } = await installedBoth();
    await manager.repair();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'dml', switching: null });
    const seen = switchingStates(states);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((state) => state.switching.variant === 'dml' && state.switching.restart === true)).toBe(true);
    expect(ports.probes).toBeGreaterThan(0);
  });

  it('calls a restart of the engine a restart', async () => {
    const { manager, states } = await installedBoth();
    await manager.restartBackend();
    await idle(manager);
    const seen = switchingStates(states);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((state) => state.switching.variant === 'dml' && state.switching.restart === true)).toBe(true);
    expect(manager.getState().switching).toBeNull();
  });

  it('is never set when the download fails, and the app keeps running', async () => {
    const { server, manager, states } = await installCpu();
    server.routes[`/${m.packs['ort-dml'].parts[0].name}`].plan.push({ status: 404 });
    await manager.switchVariant('dml');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', backendRunning: true, error: { code: 'network' }, switching: null });
    expect(switchingStates(states)).toHaveLength(0);
  });

  it('is cleared when something fails while the engine is replaced', async () => {
    const { manager, states, ports } = await installedBoth();
    ports.failStop = true; // the wait for the old engine's port to be free throws
    await manager.switchVariant('cpu');
    await idle(manager);
    expect(manager.getState().switching).toBeNull();
    expect(states.at(-1).switching).toBeNull();
    expect(switchingStates(states).length).toBeGreaterThan(0);
    expect(ports.probes).toBe(0);
  });
});

describe('the backend exits', () => {
  it('reports exit code 3 as pack_invalid with the log tail, and Repair downloads the missing pack again', async () => {
    const { server, manager } = await installCpu();
    await waitFor(() => fs.existsSync(path.join(dataDir, 'backend-env.json')));
    fs.rmSync(path.join(runtime, m.packs['torch-cpu'].key), { recursive: true });
    fake.backendMode = 'exit:3';
    await manager.restartBackend();
    await idle(manager);
    await waitFor(() => manager.getState().phase === 'backend-exited');
    expect(manager.getState()).toMatchObject({
      phase: 'backend-exited',
      error: { code: 'pack_invalid' },
      exit: { code: 3 },
      backendRunning: false,
      variant: 'cpu',
    });
    expect(manager.getState().exit.logTail).toContain('[Runtime] the packs do not match');

    fake.backendMode = 'run';
    const requests = server.requests.length;
    await manager.repair();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', error: null, exit: null, backendRunning: true });
    expect(server.requests.slice(requests).map((request) => request.path.slice(1))).toEqual(m.packs['torch-cpu'].parts.map((part) => part.name));
  });

  it('reports any other exit code as backend_exited, and Restart brings it back', async () => {
    fake.backendMode = 'exit:1';
    const { manager } = await installCpu();
    await waitFor(() => manager.getState().phase === 'backend-exited');
    expect(manager.getState()).toMatchObject({ error: { code: 'backend_exited' }, exit: { code: 1 } });
    fake.backendMode = 'run';
    await manager.restartBackend();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', error: null, exit: null, backendRunning: true });
  });

  it('reports exit code 4 as app_control_blocked: Windows blocked a file of the engine', async () => {
    fake.backendMode = 'exit:4';
    const { manager } = await installCpu();
    await waitFor(() => manager.getState().phase === 'backend-exited');
    expect(manager.getState()).toMatchObject({ error: { code: 'app_control_blocked' }, exit: { code: 4 }, backendRunning: false });
    expect(manager.getState().error.smartAppControl).toBeUndefined();
  });

  it('adds what Smart App Control says to the error, and tells the window again when it arrives', async () => {
    fake.backendMode = 'exit:4';
    let answer;
    const getSmartAppControl = vi.fn(() => new Promise((resolve) => { answer = resolve; }));
    const { manager, states } = await installCpu({ getSmartAppControl });
    await waitFor(() => manager.getState().phase === 'backend-exited');
    expect(getSmartAppControl).toHaveBeenCalledTimes(1);
    expect(manager.getState().error).toEqual({ code: 'app_control_blocked', detail: expect.any(String) });
    const before = states.length;
    answer('on');
    await waitFor(() => manager.getState().error?.smartAppControl === 'on');
    expect(states.length).toBeGreaterThan(before);
    expect(manager.getState()).toMatchObject({ phase: 'backend-exited', error: { code: 'app_control_blocked', smartAppControl: 'on' } });
  });

  it('does not ask about Smart App Control for other exit codes', async () => {
    fake.backendMode = 'exit:1';
    const getSmartAppControl = vi.fn(async () => 'on');
    const { manager } = await installCpu({ getSmartAppControl });
    await waitFor(() => manager.getState().phase === 'backend-exited');
    expect(getSmartAppControl).not.toHaveBeenCalled();
    expect(manager.getState().error).toEqual({ code: 'backend_exited', detail: expect.any(String) });
  });

  it('reports a backend that could not be started with the code of the failure', async () => {
    const { manager } = await installCpu();
    await waitFor(() => fs.existsSync(path.join(dataDir, 'backend-env.json')));
    manager.shutdown();
    await waitFor(() => !manager.isBackendRunning());
    // the packs are installed: a second manager starts the backend at once, and Windows refuses it
    const blocked = await create({
      getSmartAppControl: async () => 'on',
      startReason: async () => 'An Application Control policy has blocked this file.',
      spawn: () => {
        throw Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
      },
    });
    await blocked.manager.start();
    await waitFor(() => blocked.manager.getState().error?.smartAppControl === 'on');
    const state = blocked.manager.getState();
    expect(state).toMatchObject({ phase: 'backend-exited', backendRunning: false, error: { code: 'python_blocked', smartAppControl: 'on' } });
    expect(state.error.detail).toContain('spawn UNKNOWN Windows said: An Application Control policy has blocked this file.');
  });

  it('does not call a stop or a quit a crash', async () => {
    const { manager, states } = await installCpu();
    await manager.restartBackend();
    await idle(manager);
    manager.shutdown();
    await waitFor(() => !manager.isBackendRunning());
    expect(phases(states)).not.toContain('backend-exited');
  });
});

describe('the helper Python cannot be started during the install', () => {
  it('shows python_blocked (not io_error) with the Smart App Control state, and Retry installs again', async () => {
    const server = await withServer();
    let refuse = true;
    const { manager } = await create({
      server,
      getSmartAppControl: async () => 'on',
      startReason: async () => 'An Application Control policy has blocked this file.',
      spawn: (command, args, options) => {
        if (refuse) throw Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
        return fake.spawn(command, args, options);
      },
    });
    await manager.start();
    await manager.install('cpu');
    await idle(manager);
    await waitFor(() => manager.getState().error?.smartAppControl === 'on');
    expect(manager.getState()).toMatchObject({ phase: 'error', error: { code: 'python_blocked', smartAppControl: 'on' } });
    expect(manager.getState().error.detail).toContain('Could not start');
    expect(manager.getState().error.detail).toContain('Windows said: An Application Control policy has blocked this file.');
    refuse = false;
    await manager.retry();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', error: null });
  });
});

describe('repair', () => {
  it('re-installs a pack that fails verification, and leaves the others alone', async () => {
    const { server, manager } = await installCpu();
    fs.writeFileSync(path.join(runtime, m.packs.base.key, 'DAMAGED'), 'x');
    const before = server.requests.length;
    await manager.repair();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu' });
    expect(server.requests.slice(before).map((request) => request.path.slice(1))).toEqual(m.packs.base.parts.map((part) => part.name));
    expect(fs.existsSync(path.join(runtime, m.packs.base.key, 'DAMAGED'))).toBe(false);
  });

  it('only restarts the backend when everything verifies', async () => {
    const { server, manager } = await installCpu();
    const before = server.requests.length;
    await manager.repair();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', backendRunning: true });
    expect(server.requests).toHaveLength(before);
  });

  it('is a setup when nothing is installed', async () => {
    const server = await withServer();
    const { manager } = await create({ server });
    await manager.start();
    await manager.repair();
    await idle(manager);
    expect(manager.getState().phase).toBe('needs-setup');
  });
});

describe('files the user already has', () => {
  const writeParts = (pack, names = {}) =>
    pack.parts.map((part, index) => {
      const file = path.join(root, names[index] ?? `copy-${part.name}`);
      fs.writeFileSync(file, pack.buffers[index]);
      return file;
    });

  it('matches by content, extracts from the chosen files, leaves them in place, and never downloads', async () => {
    const server = await withServer();
    const files = [...writeParts(m.packs.base, { 0: 'Download.bin', 1: 'weird name (2)' }), ...writeParts(m.packs['torch-cpu'])];
    const { manager } = await create({ server, pickFiles: async () => files });
    await manager.start();
    await manager.useLocalFiles('cpu');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', missingParts: null });
    expect(server.requests).toHaveLength(0);
    for (const file of files) expect(fs.existsSync(file)).toBe(true);
    const packArgs = fake.calls.filter((call) => call.args.includes('extract')).map((call) => call.args.slice(call.args.indexOf('extract')));
    const base = packArgs.find((args) => args.includes(m.packs.base.id));
    expect(base.slice(-2)).toEqual([files[0], files[1]]); // part order from the manifest, not from the dialog
  });

  it('lists what is missing by name and size, installs what it can, and a second pick completes the rest', async () => {
    const server = await withServer();
    const baseFiles = writeParts(m.packs.base);
    const torchFiles = writeParts(m.packs['torch-cpu']);
    let pick = [baseFiles[0], torchFiles[0]];
    const { manager } = await create({ server, pickFiles: async () => pick });
    await manager.start();
    await manager.useLocalFiles('cpu');
    await idle(manager);
    expect(manager.getState()).toMatchObject({
      phase: 'needs-setup',
      target: 'cpu',
      missingParts: [{ name: m.packs.base.parts[1].name, size: 900 }],
      progress: null,
      error: null,
    });
    expect(manager.getState().variants.cpu.installed).toBe(false);
    expect(manager.copyLinks('cpu')).toEqual([`${server.base}${m.packs.base.parts[0].name}`, `${server.base}${m.packs.base.parts[1].name}`]);

    pick = [baseFiles[1]]; // the first part is remembered from the earlier pick
    await manager.useLocalFiles('cpu');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', missingParts: null });
    expect(server.requests).toHaveLength(0);
  });

  it('ignores files that only look like parts', async () => {
    const server = await withServer();
    const decoy = path.join(root, m.packs.base.parts[0].name); // the right name and size, wrong bytes
    fs.writeFileSync(decoy, Buffer.alloc(m.packs.base.parts[0].size, 9));
    const { manager } = await create({ server, pickFiles: async () => [decoy] });
    await manager.start();
    await manager.useLocalFiles('cpu');
    await idle(manager);
    expect(manager.getState().phase).toBe('needs-setup');
    expect(manager.getState().missingParts.map((part) => part.name)).toEqual([...m.packs.base.parts, ...m.packs['torch-cpu'].parts].map((part) => part.name));
  });

  it('does nothing when the dialog is cancelled', async () => {
    const { manager } = await create({ pickFiles: async () => null });
    await manager.start();
    await manager.useLocalFiles('cpu');
    expect(manager.getState().phase).toBe('needs-setup');
    expect(fake.calls).toHaveLength(0);
  });

  it('uses the target, else the recommendation, when no variant is given', async () => {
    const server = await withServer();
    const files = [...writeParts(m.packs.base), ...writeParts(m.packs['torch-cuda'])];
    const { manager } = await create({ server, pickFiles: async () => files });
    await manager.start();
    await manager.useLocalFiles(); // recommended: cuda
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cuda' });
  });
});

describe('clean-up', () => {
  it('removes packs no variant of this manifest uses after the backend started', async () => {
    const { manager } = await installCpu();
    manager.shutdown();
    await waitFor(() => !manager.isBackendRunning());
    const old = path.join(runtime, `base-${'a'.repeat(16)}`);
    fs.mkdirSync(old);
    fs.writeFileSync(path.join(old, 'x'), 'x');
    const second = await create();
    await second.manager.start();
    // the folder is renamed to .trash-* at once and deleted after that: wait for both
    const trash = () => fs.readdirSync(runtime).filter((name) => name.startsWith('.trash-'));
    await waitFor(() => !fs.existsSync(old) && trash().length === 0);
    expect(fs.existsSync(path.join(runtime, m.packs.base.key))).toBe(true);
    expect(fs.existsSync(path.join(runtime, 'current.json'))).toBe(true);
    expect(fs.readdirSync(runtime).filter((name) => name.startsWith('.trash-'))).toEqual([]);
  });

  it('removeUnused deletes the packs the running variant does not use, never the running ones', async () => {
    const { manager } = await installCpu();
    await manager.switchVariant('dml');
    await idle(manager);
    expect(manager.getState().installedPacksBytes).toBe(5000 + 6000 + 3000);
    // the call itself waits for the clean-up
    expect(await manager.removeUnused()).toMatchObject({ installedPacksBytes: 5000 + 3000 });
    expect(fs.readdirSync(runtime).sort()).toEqual(['current.json', m.packs.base.key, m.packs['ort-dml'].key].sort());
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'dml', installedPacksBytes: 5000 + 3000 });
    expect(manager.getState().variants.cpu.installed).toBe(false);
  });

  it('removeUnused does nothing before anything runs', async () => {
    const { manager } = await create();
    await manager.start();
    fs.mkdirSync(path.join(runtime, m.packs.base.key), { recursive: true });
    await manager.removeUnused();
    expect(fs.existsSync(path.join(runtime, m.packs.base.key))).toBe(true);
  });
});

describe('download source', () => {
  it('downloads from a custom address, remembers it in the settings file, and can go back to GitHub', async () => {
    const server = await newServer(routesFor(m.packs));
    m.raw.base_url = 'http://127.0.0.1:1/'; // the manifest's own host is dead
    const { manager } = await create();
    await manager.start();
    expect(() => manager.setDownloadSource({ kind: 'custom', url: 'http://example.com/' })).toThrow();
    expect(manager.getDownloadSource()).toEqual({ kind: 'github', url: null, baseUrl: 'http://127.0.0.1:1/' });

    expect(manager.setDownloadSource({ kind: 'custom', url: server.base.slice(0, -1) })).toEqual({ kind: 'custom', url: server.base, baseUrl: server.base });
    expect(JSON.parse(fs.readFileSync(path.join(root, 'userData', 'runtime-settings.json'), 'utf8'))).toEqual({ packsSource: { kind: 'custom', url: server.base } });
    expect(manager.copyLinks('dml')).toEqual([...m.packs.base.parts, ...m.packs['ort-dml'].parts].map((part) => `${server.base}${part.name}`));

    await manager.install('dml');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'dml' });
    expect(manager.copyLinks('dml')).toEqual([]); // nothing needed any more

    expect(manager.setDownloadSource({ kind: 'github' })).toMatchObject({ kind: 'github', url: null, baseUrl: 'http://127.0.0.1:1/' });

    // a new manager reads the saved choice
    manager.setDownloadSource({ kind: 'custom', url: server.base });
    const second = await create();
    expect(second.manager.getDownloadSource().kind).toBe('custom');
  });

  it('lets VBLIS_RUNTIME_BASE_URL win over everything, even the setting', async () => {
    const server = await newServer(routesFor(m.packs));
    m.raw.base_url = 'http://127.0.0.1:1/';
    const { manager } = await create({ env: { ...process.env, SESSIONNAME: 'Console', VBLIS_RUNTIME_BASE_URL: server.base } });
    await manager.start();
    manager.setDownloadSource({ kind: 'custom', url: 'https://mirror.example.com/p/' });
    expect(manager.getDownloadSource().baseUrl).toBe(server.base);
    await manager.install('cpu');
    await idle(manager);
    expect(manager.getState().phase).toBe('running');
  });
});

const bootCalls = () => fake.calls.filter((call) => call.args.some((arg) => /runtime_boot\.py$/.test(arg)));

describe('one job at a time', () => {
  it('restart + restart in the same tick: one restart', async () => {
    const { manager } = await installCpu();
    expect(bootCalls()).toHaveLength(1);
    await Promise.all([manager.restartBackend(), manager.restartBackend()]);
    await idle(manager);
    expect(bootCalls()).toHaveLength(2);
    expect(manager.getState()).toMatchObject({ phase: 'running', backendRunning: true, variant: 'cpu' });
  });

  it('restart + install in the same tick: the install is ignored', async () => {
    const { server, manager } = await installCpu();
    const requests = server.requests.length;
    await Promise.all([manager.restartBackend(), manager.install('dml')]);
    expect(manager.getState().target).toBeNull();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', backendRunning: true, target: null });
    expect(server.requests).toHaveLength(requests);
    expect(bootCalls()).toHaveLength(2);
  });

  it('install + restart in the same tick: the restart is ignored and does not clear the target', async () => {
    const { server, manager } = await installCpu();
    server.routes[`/${m.packs['ort-dml'].parts[0].name}`].plan.push({ stallAfter: 100 });
    await Promise.all([manager.install('dml'), manager.restartBackend()]);
    expect(manager.getState().target).toBe('dml');
    await waitForBytes(manager, server, 100);
    expect(manager.getState()).toMatchObject({ phase: 'downloading', target: 'dml', variant: 'cpu' });
    expect(bootCalls()).toHaveLength(1);
    manager.cancel(); // reaches the install
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', error: null, target: null });
  });

  it('install + install in the same tick: one download, and cancel reaches it', async () => {
    const server = await withServer();
    const first = m.packs.base.parts[0];
    server.routes[`/${first.name}`].plan.push({ stallAfter: 100 });
    const { manager } = await create({ server });
    await manager.start();
    await Promise.all([manager.install('cpu'), manager.install('dml')]);
    expect(manager.getState().target).toBe('cpu');
    await waitForBytes(manager, server, 100);
    expect(server.requests.map((request) => request.path)).toEqual([`/${first.name}`]);
    manager.cancel();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'needs-setup', target: null, error: null });
    expect(server.requests.every((request) => !request.path.includes(m.packs['ort-dml'].id))).toBe(true);
  });

  it('install + repair + local files in the same tick: only the install runs', async () => {
    const server = await withServer();
    server.routes[`/${m.packs.base.parts[0].name}`].plan.push({ stallAfter: 100 });
    let dialogs = 0;
    const { manager } = await create({ server, pickFiles: async () => { dialogs += 1; return null; } });
    await manager.start();
    await Promise.all([manager.install('cpu'), manager.repair(), manager.useLocalFiles('cpu'), manager.removeUnused(), manager.retry()]);
    expect(dialogs).toBe(0);
    expect(manager.getState().target).toBe('cpu');
    manager.cancel();
    await idle(manager);
  });

  it('does not restart from the setup or an error screen', async () => {
    const { server, manager } = await installCpu();
    manager.shutdown();
    await waitFor(() => !manager.isBackendRunning());
    fs.rmSync(path.join(runtime, m.packs['torch-cpu'].key, 'data.bin')); // damaged: the next start needs setup
    const second = await create({ server });
    await second.manager.start();
    expect(second.manager.getState().phase).toBe('needs-setup');
    const before = bootCalls().length;
    await second.manager.restartBackend();
    await idle(second.manager);
    expect(second.manager.getState()).toMatchObject({ phase: 'needs-setup', backendRunning: false });
    expect(bootCalls()).toHaveLength(before);

    const broken = await create({ config: { manifest: null, error: { code: 'no_manifest', detail: 'x' } } });
    await broken.manager.start();
    await broken.manager.restartBackend();
    expect(broken.manager.getState().phase).toBe('error');
  });

  it('keeps every command out while the file dialog is open, until the job is claimed', async () => {
    const server = await withServer();
    const files = [];
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const { manager } = await create({ server, pickFiles: () => gate });
    await manager.start();
    for (const pack of [m.packs.base, m.packs['torch-cpu']]) {
      pack.parts.forEach((part, index) => {
        const file = path.join(root, `picked-${part.name}`);
        fs.writeFileSync(file, pack.buffers[index]);
        files.push(file);
      });
    }
    const pending = manager.useLocalFiles('cpu');
    await manager.install('dml'); // the dialog is open
    await manager.repair();
    expect(manager.getState().target).toBeNull();
    release(files);
    await manager.install('dml'); // the dialog has answered, but the job is not claimed yet
    expect(manager.getState().target).not.toBe('dml');
    await pending;
    expect(manager.getState().target).toBe('cpu');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu' });
    expect(server.requests).toHaveLength(0);
  });
});

describe('every extracted part is checked at the point of use', () => {
  const writeParts = (pack, prefix = 'copy-') =>
    pack.parts.map((part, index) => {
      const file = path.join(root, `${prefix}${part.name}`);
      fs.writeFileSync(file, pack.buffers[index]);
      return file;
    });
  const downloadsDirectory = () => path.join(runtime, 'downloads');

  it('a stale file of the right size in downloads is not trusted: hash_mismatch, and it is deleted', async () => {
    const server = await withServer();
    fs.mkdirSync(downloadsDirectory(), { recursive: true });
    for (const part of m.packs.base.parts) fs.writeFileSync(path.join(downloadsDirectory(), part.name), Buffer.alloc(part.size, 7));
    const torchFiles = writeParts(m.packs['torch-cpu']);
    const pick = torchFiles;
    const { manager } = await create({ server, pickFiles: async () => pick });
    await manager.start();
    await manager.useLocalFiles('cpu');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'error', error: { code: 'hash_mismatch' }, variant: null, backendRunning: false });
    expect(fs.existsSync(path.join(runtime, 'current.json'))).toBe(false);
    expect(fs.existsSync(path.join(runtime, m.packs.base.key))).toBe(false);
    for (const part of m.packs.base.parts) expect(fs.existsSync(path.join(downloadsDirectory(), part.name))).toBe(false);
    for (const file of torchFiles) expect(fs.existsSync(file)).toBe(true); // the user's files stay

    // Install now downloads the base pack (the torch file the user picked is still good)
    await manager.install('cpu');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu' });
    expect(server.requests.map((request) => request.path.slice(1)).sort()).toEqual(m.packs.base.parts.map((part) => part.name).sort());
  });

  // the torch pack has three parts here, so two picked files leave it incomplete (a complete pack is extracted at once)
  async function pickTwoOfThree() {
    m = makeManifest({ multipartTorch: true });
    const server = await withServer();
    const torchFiles = writeParts(m.packs['torch-cuda']);
    const { manager } = await create({ server, pickFiles: async () => [torchFiles[0], torchFiles[1]] });
    await manager.start();
    await manager.useLocalFiles('cuda');
    await idle(manager);
    expect(manager.getState().phase).toBe('needs-setup');
    return { server, manager, torchFiles, parts: m.packs['torch-cuda'].parts };
  }

  it('a picked file that changed after picking (other time stamp) is dropped, and Install downloads that part', async () => {
    const { server, manager, torchFiles, parts } = await pickTwoOfThree();
    fs.writeFileSync(torchFiles[0], Buffer.alloc(parts[0].size, 5)); // same size, other bytes
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(torchFiles[0], later, later);
    await manager.install('cuda');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cuda' });
    const asked = server.requests.map((request) => request.path.slice(1));
    expect(asked).toContain(parts[0].name); // the changed file was not used
    expect(asked).toContain(parts[2].name); // never picked
    expect(asked).not.toContain(parts[1].name); // the untouched one still was
  });

  it('a picked file changed behind its back (same size, same time stamp): hash_mismatch, forgotten, and Retry downloads again', async () => {
    const { server, manager, torchFiles, parts } = await pickTwoOfThree();
    const stats = fs.statSync(torchFiles[1]);
    fs.writeFileSync(torchFiles[1], Buffer.alloc(parts[1].size, 5));
    fs.utimesSync(torchFiles[1], stats.atime, stats.mtime);

    await manager.install('cuda');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'error', error: { code: 'hash_mismatch' }, target: 'cuda', variant: null });
    expect(fs.existsSync(torchFiles[1])).toBe(true); // never delete the user's file
    expect(fs.existsSync(path.join(runtime, 'current.json'))).toBe(false);
    const askedBefore = server.requests.map((request) => request.path.slice(1));
    expect(askedBefore).not.toContain(parts[0].name);
    for (const part of parts) expect(fs.existsSync(path.join(downloadsDirectory(), part.name))).toBe(false); // what the app downloaded for this pack is gone

    await manager.retry();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cuda', error: null });
    const askedAfter = server.requests.slice(askedBefore.length).map((request) => request.path.slice(1));
    expect(askedAfter).toEqual(parts.map((part) => part.name)); // all three parts again, from the network
  });

  it('a picked file that was moved away does not break Install or Retry', async () => {
    const server = await withServer();
    const baseFiles = writeParts(m.packs.base);
    const { manager } = await create({ server, pickFiles: async () => [baseFiles[0]] });
    await manager.start();
    await manager.useLocalFiles('cpu');
    await idle(manager);
    expect(manager.getState().phase).toBe('needs-setup');
    fs.mkdirSync(path.join(root, 'elsewhere'));
    fs.renameSync(baseFiles[0], path.join(root, 'elsewhere', path.basename(baseFiles[0])));
    await manager.install('cpu');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', error: null });
    expect(server.requests.map((request) => request.path.slice(1))).toContain(m.packs.base.parts[0].name);
  });

  it('a wrong download of the right size from the server is caught by the download hash, as before', async () => {
    const server = await withServer();
    server.routes[`/${m.packs.base.parts[0].name}`].plan.push({ garbage: true });
    const { manager } = await create({ server });
    await manager.start();
    await manager.install('cpu');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'error', error: { code: 'hash_mismatch' } });
  });
});

describe('repair when the check itself fails', () => {
  it('is an io_error, not a reason to download again', async () => {
    const { server, manager } = await installCpu();
    const requests = server.requests.length;
    fake.extractMode = 'verify-crash';
    await manager.repair();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'error', error: { code: 'io_error' } });
    expect(server.requests).toHaveLength(requests);
    expect(fs.existsSync(path.join(runtime, m.packs.base.key, 'data.bin'))).toBe(true);
    // Retry runs the check again, and now it works
    fake.extractMode = 'ok';
    await manager.retry();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu', error: null });
    expect(server.requests).toHaveLength(requests);
  });

  it('only a real "not ok" report counts as damaged', async () => {
    const { server, manager } = await installCpu();
    fs.writeFileSync(path.join(runtime, m.packs['torch-cpu'].key, 'DAMAGED'), 'x');
    const requests = server.requests.length;
    await manager.repair();
    await idle(manager);
    expect(manager.getState().phase).toBe('running');
    expect(server.requests.slice(requests).map((request) => request.path.slice(1))).toEqual(m.packs['torch-cpu'].parts.map((part) => part.name));
  });

  it('on the no_manifest screen it changes nothing', async () => {
    const { manager } = await create({ config: { manifest: null, error: { code: 'no_manifest', detail: 'no manifest' } } });
    await manager.start();
    await manager.repair();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'error', error: { code: 'no_manifest' } });
    await manager.retry();
    expect(manager.getState()).toMatchObject({ phase: 'error', error: { code: 'no_manifest' } });
  });

  it('on a configuration error with a good manifest, no command starts anything', async () => {
    const server = await withServer();
    const { manager } = await create({ server, config: { error: { code: 'io_error', detail: 'VBLIS_DATA_DIR is required' } } });
    await manager.start();
    await manager.repair();
    await manager.install('cpu');
    await manager.restartBackend();
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'error', error: { code: 'io_error' }, target: null });
    expect(server.requests).toHaveLength(0);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('leftover downloads', () => {
  it('count as space used, stay for a later resume, and removeUnused deletes them', async () => {
    const { server, manager } = await installCpu();
    expect(manager.getState().installedPacksBytes).toBe(11000);
    const part = m.packs['ort-dml'].parts[0];
    server.routes[`/${part.name}`].plan.push({ stallAfter: 300 });
    await manager.switchVariant('dml');
    await waitForBytes(manager, server, 300);
    manager.cancel();
    await idle(manager);
    const downloadsDirectory = path.join(runtime, 'downloads');
    expect(fs.statSync(path.join(downloadsDirectory, `${part.name}.partial`)).size).toBe(300);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu' });
    const used = manager.getState().installedPacksBytes;
    expect(used).toBeGreaterThanOrEqual(11000 + 300);
    expect(used).toBeLessThan(11000 + 300 + 2000); // the small description file counts too

    await manager.removeUnused();
    expect(fs.existsSync(downloadsDirectory)).toBe(false);
    expect(manager.getState().installedPacksBytes).toBe(11000);
    expect(fs.existsSync(path.join(runtime, m.packs.base.key))).toBe(true); // the running packs stay
  });

  it('removeUnused leaves the partial files alone while a job runs', async () => {
    const { server, manager } = await installCpu();
    const part = m.packs['ort-dml'].parts[0];
    server.routes[`/${part.name}`].plan.push({ stallAfter: 300 });
    await manager.switchVariant('dml');
    await waitForBytes(manager, server, 300);
    await manager.removeUnused(); // ignored: a job is running
    expect(fs.existsSync(path.join(runtime, 'downloads', `${part.name}.partial`))).toBe(true);
    manager.cancel();
    await idle(manager);
  });

  it('a later retry resumes the kept partial file', async () => {
    const { server, manager } = await installCpu();
    const part = m.packs['ort-dml'].parts[0];
    server.routes[`/${part.name}`].plan.push({ stallAfter: 300 });
    await manager.switchVariant('dml');
    await waitForBytes(manager, server, 300);
    manager.cancel();
    await idle(manager);
    await manager.switchVariant('dml');
    await idle(manager);
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'dml' });
    expect(server.requests.at(-1).range).toBe('bytes=300-');
  });
});

describe('the backend environment', () => {
  it('survives a data folder with a ";" and non-ASCII letters in its path', async () => {
    dataDir = path.join(root, 'da;ta \u00e9 \u65e5\u672c');
    runtime = path.join(dataDir, 'runtime');
    fs.mkdirSync(dataDir, { recursive: true });
    const { manager } = await installCpu();
    expect(manager.getState()).toMatchObject({ phase: 'running', variant: 'cpu' });
    await waitFor(() => fs.existsSync(path.join(dataDir, 'backend-env.json')));
    const env = backendEnv();
    expect(env.VBLIS_DATA_DIR).toBe(dataDir);
    expect(env.VBLIS_RUNTIME_DIR).toBe(runtime);
    expect(env.VBLIS_PACKS.split(';')).toEqual([m.packs.base.key, m.packs['torch-cpu'].key]);
    expect(env.VBLIS_PACK_IDS).toBeNull();
    expect(fs.existsSync(path.join(runtime, 'current.json'))).toBe(true);
  });

  it('does not pass a stale VBLIS_PACK_IDS from the environment on', async () => {
    const { manager } = await installCpu({ env: { ...process.env, SESSIONNAME: 'Console', VBLIS_PACK_IDS: 'stale' } });
    expect(manager.getState().phase).toBe('running');
    await waitFor(() => fs.existsSync(path.join(dataDir, 'backend-env.json')));
    expect(backendEnv().VBLIS_PACK_IDS).toBeNull();
  });
});

describe('quitting', () => {
  it('does not start a backend that would outlive the app, even in the middle of an install', async () => {
    const server = await withServer();
    let manager;
    const ctx = await create({
      server,
      waitPortFree: async () => {
        manager.shutdown(); // the app is closed just before the backend would start
      },
    });
    manager = ctx.manager;
    await manager.start();
    await manager.install('cpu');
    await idle(manager);
    expect(bootCalls()).toHaveLength(0);
    expect(manager.isBackendRunning()).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'backend-env.json'))).toBe(false);
  });

  it('does not restart after shutdown either', async () => {
    const { manager } = await installCpu();
    manager.shutdown();
    await waitFor(() => !manager.isBackendRunning());
    await manager.restartBackend();
    await idle(manager);
    expect(bootCalls()).toHaveLength(1);
  });
});

describe('stopAndWait (for the updater)', () => {
  it('returns only after the backend process has exited and its port is free', async () => {
    const events = [];
    let current = null;
    const { manager } = await installCpu({
      waitPortFree: async () => {
        events.push(`port-free (running: ${current?.isBackendRunning()})`);
      },
    });
    current = manager;
    await waitFor(() => fs.existsSync(path.join(dataDir, 'backend-env.json')));
    expect(manager.isBackendRunning()).toBe(true);
    await manager.stopAndWait();
    expect(manager.isBackendRunning()).toBe(false);
    expect(events.at(-1)).toBe('port-free (running: false)');
    expect(manager.getState().backendRunning).toBe(false);
  });

  it('still waits for the exit when shutdown() already killed the process', async () => {
    const { manager } = await installCpu();
    await waitFor(() => fs.existsSync(path.join(dataDir, 'backend-env.json')));
    manager.shutdown(); // kills, does not wait
    await manager.stopAndWait();
    expect(manager.isBackendRunning()).toBe(false);
  });

  it('can be called twice, also at the same time', async () => {
    const { manager } = await installCpu();
    await waitFor(() => fs.existsSync(path.join(dataDir, 'backend-env.json')));
    await Promise.all([manager.stopAndWait(), manager.stopAndWait()]);
    await manager.stopAndWait();
    expect(manager.isBackendRunning()).toBe(false);
  });

  it('behaves like shutdown: no backend starts afterwards', async () => {
    const { manager } = await installCpu();
    await manager.stopAndWait();
    await manager.restartBackend();
    await idle(manager);
    expect(bootCalls()).toHaveLength(1);
    expect(manager.isBackendRunning()).toBe(false);
  });

  it('works when nothing ever ran', async () => {
    const { manager } = await create();
    await manager.stopAndWait();
    expect(manager.isBackendRunning()).toBe(false);
  });
});

describe('resumeAfterStop (the installer could not be started)', () => {
  it('starts the backend of the active variant again after stopAndWait', async () => {
    const { manager } = await installCpu();
    await waitFor(() => fs.existsSync(path.join(dataDir, 'backend-env.json')));
    await manager.stopAndWait();
    expect(manager.getState().backendRunning).toBe(false);
    expect(bootCalls()).toHaveLength(1);

    const state = await manager.resumeAfterStop();
    expect(state).toMatchObject({ phase: 'running', backendRunning: true, error: null, exit: null });
    expect(manager.isBackendRunning()).toBe(true);
    await waitFor(() => bootCalls().length === 2);
    expect(manager.updateInfo().variant).toBe('cpu');
    // the manager works as before: a restart is possible again
    await manager.restartBackend();
    await idle(manager);
    expect(bootCalls()).toHaveLength(3);
    expect(manager.getState().backendRunning).toBe(true);
  });

  it('also resumes after shutdown() alone', async () => {
    const { manager } = await installCpu();
    manager.shutdown();
    await manager.stopAndWait();
    await manager.resumeAfterStop();
    expect(manager.isBackendRunning()).toBe(true);
  });

  it('does nothing when the manager was not shut down', async () => {
    const { manager } = await installCpu();
    await manager.resumeAfterStop();
    expect(bootCalls()).toHaveLength(1);
    expect(manager.isBackendRunning()).toBe(true);
  });

  it('does nothing when there is no variant to start', async () => {
    const { manager } = await create();
    await manager.start();
    await manager.stopAndWait();
    await manager.resumeAfterStop();
    expect(manager.isBackendRunning()).toBe(false);
    expect(bootCalls()).toHaveLength(0);
  });

  it('gives up when the app shuts down again meanwhile', async () => {
    const { manager } = await installCpu();
    await manager.stopAndWait();
    const pending = manager.resumeAfterStop();
    manager.shutdown(); // the window was closed while it waited
    await pending;
    expect(manager.isBackendRunning()).toBe(false);
    expect(bootCalls()).toHaveLength(1);
  });
});

describe('updateInfo (for the updater)', () => {
  it('names the variant and the installed packs, as a copy', async () => {
    const { manager } = await installCpu();
    const info = manager.updateInfo();
    expect(info.variant).toBe('cpu');
    expect(info.busy).toBe(false);
    expect(info.installedKeys).toBeInstanceOf(Set);
    expect([...info.installedKeys].sort()).toEqual([m.packs.base.key, m.packs['torch-cpu'].key].sort());
    info.installedKeys.clear(); // the manager's own set is untouched
    expect(manager.updateInfo().installedKeys.size).toBe(2);
  });

  it('is busy while a job runs, and has no variant before one is installed', async () => {
    const server = await withServer();
    const { manager } = await create({ server });
    await manager.start();
    expect(manager.updateInfo()).toMatchObject({ variant: null, busy: false });
    await manager.install('cpu');
    expect(manager.updateInfo().busy).toBe(true);
    await idle(manager);
    expect(manager.updateInfo()).toMatchObject({ variant: 'cpu', busy: false });
  });
});

describe('state events', () => {
  it('throttles progress but sends the first and the last', async () => {
    const server = await withServer();
    const { manager, states } = await create({ server, stateIntervalMs: 60_000 });
    await manager.start();
    await manager.install('cpu');
    await idle(manager);
    // with a one-minute interval almost nothing but phase changes gets through
    expect(states.filter((state) => state.phase === 'downloading').length).toBeLessThan(5);
    expect(manager.getState().phase).toBe('running');
  });

  it('gives a plain object that survives the IPC copy', async () => {
    const { manager } = await installCpu();
    expect(() => structuredClone(manager.getState())).not.toThrow();
    expect(JSON.parse(JSON.stringify(manager.getState()))).toEqual(manager.getState());
  });

  it('unsubscribes', async () => {
    const { manager } = await create();
    const seen = [];
    const off = manager.subscribe((state) => seen.push(state.phase));
    off();
    await manager.start();
    expect(seen).toEqual([]);
  });
});
