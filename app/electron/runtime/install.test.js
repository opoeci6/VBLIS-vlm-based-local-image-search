// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawn as nodeSpawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  checkPackQuick,
  cleanupLeftovers,
  currentFor,
  extractPack,
  listUnusedPacks,
  mapExtractFailure,
  matchLocalFiles,
  quickCheck,
  readCurrent,
  runHelper,
  scanInstalled,
  trashPacks,
  verifyPack,
  writeCurrent,
} from './install.js';
import { validateManifest } from './manifest.js';
import { createFakePython, makeManifest, makeTempDir, noSleep, removeTempDir, sha256 } from './test-helpers.js';

let root;
let runtime;
let apiDir;
let script;
let fake;
const manifestData = makeManifest();
const manifest = validateManifest(manifestData.raw);
const cpuBase = manifest.packs[manifestData.packs.base.key];
const cpuTorch = manifest.packs[manifestData.packs['torch-cpu'].key];

beforeEach(() => {
  root = makeTempDir();
  runtime = path.join(root, 'runtime');
  apiDir = path.join(root, 'api');
  fs.mkdirSync(apiDir);
  script = path.join(apiDir, 'runtime_extract.py');
  fake = createFakePython();
});
afterEach(() => removeTempDir(root));

vi.setConfig({ testTimeout: 30_000 });

// The part files hold the real bytes: the extractor checks them against the manifest hashes
const extract = (pack, extra = {}) => {
  const bytes = manifestData.packs[Object.keys(manifestData.packs).find((name) => manifestData.packs[name].key === pack.key)].buffers;
  const partPaths = pack.parts.map((part) => path.join(root, part.name));
  partPaths.forEach((file, index) => fs.writeFileSync(file, bytes[index]));
  return extractPack({ spawn: fake.spawn, python: 'python.exe', script, runtimeDir: runtime, pack, partPaths, sleep: noSleep, ...extra });
};

describe('extractPack', () => {
  it('extracts into .tmp, renames to <kind>-<id> and reports progress', async () => {
    const progress = [];
    const dir = await extract(cpuBase, { onProgress: (p) => progress.push(p) });
    expect(dir).toBe(path.join(runtime, cpuBase.key));
    expect(fs.readdirSync(runtime)).toEqual([cpuBase.key]);
    expect(fs.readdirSync(dir).sort()).toEqual(['.vblis-pack.json', 'data.bin']);
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1).bytes).toBe(cpuBase.unpackedBytes);
  });

  it('passes the expected values and every part to the helper', async () => {
    await extract(cpuBase);
    const { args, options } = fake.calls[0];
    expect(args.slice(0, 3)).toEqual(['-I', '-B', '-u']);
    expect(args).toContain('extract');
    expect(args[args.indexOf('--expect-id') + 1]).toBe(cpuBase.id);
    expect(args[args.indexOf('--expect-kind') + 1]).toBe('base');
    expect(args[args.indexOf('--expect-bytes') + 1]).toBe(String(cpuBase.unpackedBytes));
    expect(args[args.indexOf('--expect-files') + 1]).toBe(String(cpuBase.files));
    expect(args.slice(-2)).toEqual(cpuBase.parts.map((part) => path.join(root, part.name)));
    // one --part-sha256 per part, in the same order, before the parts
    expect(args.filter((arg) => arg === '--part-sha256')).toHaveLength(2);
    const hashes = args.flatMap((arg, index) => (arg === '--part-sha256' ? [args[index + 1]] : []));
    expect(hashes).toEqual(cpuBase.parts.map((part) => part.sha256));
    expect(args.indexOf(args.at(-2))).toBeGreaterThan(args.lastIndexOf('--part-sha256') + 1);
    expect(args[args.indexOf('--dest') + 1]).toMatch(/[\\/]\.tmp-[0-9a-f]{16}-[0-9a-f]+$/);
    expect(options).toMatchObject({ windowsHide: true, cwd: apiDir });
  });

  it.each([
    ['fail:4:corrupt_archive', 'corrupt_archive'],
    ['fail:5:unsafe_member', 'unsafe_member'],
    ['fail:6:too_large', 'too_large'],
    ['fail:7:path_too_long', 'path_too_long'],
    ['fail:8:marker_mismatch', 'marker_mismatch'],
    ['fail:9:io_error', 'io_error'],
    ['fail:2:bad_args', 'io_error'],
    ['fail:11:hash_mismatch', 'hash_mismatch'],
  ])('maps %s to %s and removes the temporary folder', async (mode, code) => {
    fake.extractMode = mode;
    await expect(extract(cpuBase)).rejects.toMatchObject({ code });
    expect(fs.readdirSync(runtime)).toEqual([]);
  });

  it('maps exit 11 to hash_mismatch even without an error line, and a really wrong part too', async () => {
    expect(mapExtractFailure(null, 11)).toMatchObject({ code: 'hash_mismatch' });
    const partPaths = cpuBase.parts.map((part, index) => {
      const file = path.join(root, part.name);
      fs.writeFileSync(file, index === 1 ? Buffer.alloc(part.size, 3) : manifestData.packs.base.buffers[index]);
      return file;
    });
    await expect(
      extractPack({ spawn: fake.spawn, python: 'python.exe', script, runtimeDir: runtime, pack: cpuBase, partPaths, sleep: noSleep }),
    ).rejects.toMatchObject({ code: 'hash_mismatch', detail: partPaths[1] });
    expect(fs.readdirSync(runtime)).toEqual([]);
  });

  it('refuses a part list that does not fit the pack', async () => {
    await expect(
      extractPack({ spawn: fake.spawn, python: 'python.exe', script, runtimeDir: runtime, pack: cpuBase, partPaths: [path.join(root, 'only-one')], sleep: noSleep }),
    ).rejects.toMatchObject({ code: 'io_error' });
    expect(fake.calls).toHaveLength(0);
  });

  it('fails when the helper exits 0 without saying it is done', async () => {
    fake.extractMode = 'silent';
    await expect(extract(cpuBase)).rejects.toMatchObject({ code: 'io_error' });
    expect(fs.readdirSync(runtime)).toEqual([]);
  });

  it('can be cancelled: the helper is killed and nothing is left', async () => {
    fake.extractMode = 'slow';
    const controller = new AbortController();
    const pending = extract(cpuBase, { signal: controller.signal, onProgress: () => controller.abort() });
    await expect(pending).rejects.toMatchObject({ code: 'cancelled' });
    expect(fs.readdirSync(runtime)).toEqual([]);
  });

  it('reports a Python that can not start as python_blocked, and a missing one as python_missing (not io_error)', async () => {
    const spawn = () => {
      throw new Error('boom');
    };
    const startReason = async () => null;
    await expect(extract(cpuBase, { spawn, startReason })).rejects.toMatchObject({ code: 'python_blocked' });
    await expect(extract(cpuBase, { python: path.join(root, 'no-such-python.exe'), spawn: (...args) => nodeSpawn(...args), startReason })).rejects.toMatchObject({ code: 'python_missing' });
    expect(fs.readdirSync(runtime)).toEqual([]);
  });

  it('puts a rebuilt pack in place of a damaged folder', async () => {
    const dir = path.join(runtime, cpuBase.key);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'DAMAGED'), 'x');
    await extract(cpuBase);
    expect(fs.readdirSync(runtime)).toEqual([cpuBase.key]);
    expect(fs.existsSync(path.join(dir, 'DAMAGED'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'data.bin'))).toBe(true);
  });

  it('retries the rename while the antivirus holds the folder', async () => {
    let calls = 0;
    const realRename = fs.promises.rename;
    const { renameWithRetry } = await import('./fsutil.js');
    const flaky = async (from, to) => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return realRename(from, to);
    };
    fs.writeFileSync(path.join(root, 'a'), 'x');
    await renameWithRetry(path.join(root, 'a'), path.join(root, 'b'), { rename: flaky, sleep: noSleep });
    expect(calls).toBe(3);
    expect(fs.existsSync(path.join(root, 'b'))).toBe(true);
    await expect(
      renameWithRetry(path.join(root, 'b'), path.join(root, 'c'), {
        rename: async () => {
          throw Object.assign(new Error('denied'), { code: 'EPERM' });
        },
        sleep: noSleep,
        delays: [1, 1],
      }),
    ).rejects.toMatchObject({ code: 'EPERM' });
    await expect(
      renameWithRetry('x', 'y', {
        rename: async () => {
          throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        },
        sleep: noSleep,
      }),
    ).rejects.toMatchObject({ code: 'ENOENT' }); // other errors are not retried
  });
});

describe('mapExtractFailure', () => {
  it('prefers the error line, then the exit code', () => {
    expect(mapExtractFailure({ error: 'too_large', detail: 'big' }, 4)).toMatchObject({ code: 'too_large', detail: 'big' });
    expect(mapExtractFailure(null, 4)).toMatchObject({ code: 'corrupt_archive' });
    expect(mapExtractFailure(null, 1, 'Traceback')).toMatchObject({ code: 'io_error' });
    expect(mapExtractFailure({ error: 'weird' }, 7)).toMatchObject({ code: 'path_too_long' });
  });
});

describe('runHelper', () => {
  it('reads JSON lines split across chunks and ignores other output', async () => {
    const lines = [];
    const script = 'process.stdout.write(\'{"phase":"a",\'); setTimeout(()=>{process.stdout.write(\'"n":1}\\nnot json\\n{"error":"x","detail":"d"}\');},50)';
    const ok = await runHelper({ spawn: nodeSpawn, python: process.execPath, args: ['-e', script], onLine: (line) => lines.push(line) });
    expect(lines).toEqual([{ phase: 'a', n: 1 }, { error: 'x', detail: 'd' }]);
    expect(ok).toMatchObject({ code: 0, errorLine: { error: 'x' } });
  });

  const failingSpawn = (code, { sync = false } = {}) => () => {
    const error = Object.assign(new Error(`spawn ${code}`), { code });
    if (sync) throw error;
    const child = new EventEmitter();
    queueMicrotask(() => {
      child.emit('error', error);
      child.emit('close', -4094); // node closes the child after the error as well
    });
    return Object.assign(child, { stdout: null, stderr: null });
  };

  it('reports a missing helper Python as python_missing, without asking Windows', async () => {
    const startReason = vi.fn(async () => 'never');
    await expect(runHelper({ spawn: failingSpawn('ENOENT'), python: 'D:\\py\\python.exe', args: [], startReason })).rejects.toMatchObject({
      code: 'python_missing',
      detail: 'Could not start D:\\py\\python.exe: spawn ENOENT',
    });
    expect(startReason).not.toHaveBeenCalled();
  });

  it.each([false, true])('reports a Python that Windows refuses to start as python_blocked, with the reason (spawn throws: %s)', async (sync) => {
    const startReason = vi.fn(async () => 'An Application Control policy has blocked this file.');
    await expect(runHelper({ spawn: failingSpawn('UNKNOWN', { sync }), python: 'D:\\py\\python.exe', args: [], startReason })).rejects.toMatchObject({
      code: 'python_blocked',
      detail: 'Could not start D:\\py\\python.exe: spawn UNKNOWN Windows said: An Application Control policy has blocked this file.',
    });
    expect(startReason).toHaveBeenCalledWith({ python: 'D:\\py\\python.exe' });
  });

  it('gives python_blocked without a reason when Windows has none', async () => {
    await expect(runHelper({ spawn: failingSpawn('EACCES'), python: 'p.exe', args: [], startReason: async () => null })).rejects.toMatchObject({
      code: 'python_blocked',
      detail: 'Could not start p.exe: spawn EACCES',
    });
  });
});

describe('verifyPack', () => {
  it('reports ok, and damaged', async () => {
    await extract(cpuBase);
    const packDir = path.join(runtime, cpuBase.key);
    const progress = [];
    const good = await verifyPack({ spawn: fake.spawn, python: 'p', script, packDir, pack: cpuBase, onProgress: (p) => progress.push(p) });
    expect(good).toMatchObject({ ok: true, problem: null });
    expect(progress).toHaveLength(1);
    fs.writeFileSync(path.join(packDir, 'DAMAGED'), '');
    expect(await verifyPack({ spawn: fake.spawn, python: 'p', script, packDir, pack: cpuBase })).toMatchObject({ ok: false, changed: ['data.bin'] });
    expect(await verifyPack({ spawn: fake.spawn, python: 'p', script, packDir: path.join(runtime, 'nope'), pack: cpuBase })).toMatchObject({ ok: false, problem: 'missing' });
  });

  it('is an error, not a damaged pack, when the check could not run or gave no report', async () => {
    await extract(cpuBase);
    const packDir = path.join(runtime, cpuBase.key);
    fake.extractMode = 'verify-crash';
    await expect(verifyPack({ spawn: fake.spawn, python: 'p', script, packDir, pack: cpuBase })).rejects.toMatchObject({ code: 'io_error' });
    const noStart = () => {
      throw new Error('boom');
    };
    const startReason = async () => null;
    await expect(verifyPack({ spawn: noStart, python: 'p', script, packDir, pack: cpuBase, startReason })).rejects.toMatchObject({ code: 'python_blocked' });
    await expect(verifyPack({ spawn: nodeSpawn, python: path.join(root, 'no-such.exe'), script, packDir, pack: cpuBase, startReason })).rejects.toMatchObject({ code: 'python_missing' });
  });
});

describe('the quick check', () => {
  const installAll = async (variant = 'cpu') => {
    const { variantPacks } = await import('./manifest.js');
    for (const pack of variantPacks(manifest, variant)) await extract(pack);
    await writeCurrent(runtime, manifest, variant);
  };

  it('passes for a complete install', async () => {
    await installAll();
    const result = await quickCheck(runtime, manifest);
    expect(result).toMatchObject({ ok: true, variant: 'cpu' });
    expect(result.current.packs.map((pack) => pack.dir)).toEqual([cpuBase.key, cpuTorch.key]);
  });

  it('needs setup when nothing is installed or current.json is damaged', async () => {
    expect(await quickCheck(runtime, manifest)).toMatchObject({ ok: false, reason: 'no_current' });
    fs.mkdirSync(runtime, { recursive: true });
    fs.writeFileSync(path.join(runtime, 'current.json'), '{nope');
    expect(await quickCheck(runtime, manifest)).toMatchObject({ ok: false, reason: 'no_current' });
  });

  it('fails when a pack folder is missing', async () => {
    await installAll();
    fs.rmSync(path.join(runtime, cpuTorch.key), { recursive: true });
    expect(await quickCheck(runtime, manifest)).toMatchObject({ ok: false, reason: 'pack_missing', variant: 'cpu' });
  });

  it('fails when the marker has another id or kind', async () => {
    await installAll();
    const file = path.join(runtime, cpuTorch.key, '.vblis-pack.json');
    const marker = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...marker, id: '0'.repeat(16) }));
    expect(await quickCheck(runtime, manifest)).toMatchObject({ ok: false, reason: 'marker_mismatch' });
    fs.writeFileSync(file, JSON.stringify({ ...marker, kind: 'torch-cuda' }));
    expect(await quickCheck(runtime, manifest)).toMatchObject({ ok: false, reason: 'marker_mismatch' });
    fs.writeFileSync(file, '{broken');
    expect(await quickCheck(runtime, manifest)).toMatchObject({ ok: false, reason: 'marker_unreadable' });
  });

  it('fails when a sentinel has the wrong size or is gone', async () => {
    await installAll();
    const data = path.join(runtime, cpuBase.key, 'data.bin');
    fs.writeFileSync(data, 'hello world');
    expect(await quickCheck(runtime, manifest)).toMatchObject({ ok: false, reason: 'sentinel_changed' });
    fs.rmSync(data);
    expect(await quickCheck(runtime, manifest)).toMatchObject({ ok: false, reason: 'sentinel_missing' });
  });

  const withSentinels = async (sentinels) => {
    const file = path.join(runtime, cpuTorch.key, '.vblis-pack.json');
    const marker = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (sentinels === undefined) delete marker.sentinels;
    else marker.sentinels = sentinels;
    fs.writeFileSync(file, JSON.stringify(marker));
    return checkPackQuick(runtime, cpuTorch);
  };

  it.each([
    ['a path that leaves the pack folder', '../outside'],
    ['a deeper path that leaves it', 'a/../../outside'],
    ['an absolute path', '/abs'],
    ['a drive letter', 'C:/x'],
    ['a colon', 'a:b'],
    ['a backslash', 'a\\b'],
    ['an empty component', 'a//b'],
    ['a trailing slash', 'a/'],
    ['an empty path', ''],
    ['a dot component', 'a/./b'],
    ['a trailing dot', 'a/b.'],
    ['a trailing space', 'a/b '],
    ['a forbidden character', 'a/b<c'],
    ['a question mark', 'what?'],
    ['a control character', 'a/b\u0007'],
    ['a device name', 'a/NUL'],
    ['a device name with an extension', 'a/com1.txt'],
    ['a path that is not text', 7],
  ])('refuses a sentinel with %s', async (_label, bad) => {
    await installAll();
    expect(await withSentinels([{ path: bad, size: 1 }])).toMatchObject({ ok: false, reason: 'marker_mismatch' });
  });

  it('refuses sentinels that are not a list, or entries with a bad size', async () => {
    await installAll();
    expect(await withSentinels(undefined)).toMatchObject({ ok: false, reason: 'marker_mismatch' });
    expect(await withSentinels({ path: 'data.bin', size: 5 })).toMatchObject({ ok: false, reason: 'marker_mismatch' });
    expect(await withSentinels('data.bin')).toMatchObject({ ok: false, reason: 'marker_mismatch' });
    for (const size of [-1, 1.5, '5', null, undefined, true, Number.NaN]) {
      expect(await withSentinels([{ path: 'data.bin', size }]), String(size)).toMatchObject({ ok: false, reason: 'marker_mismatch' });
    }
    expect(await withSentinels([null])).toMatchObject({ ok: false, reason: 'marker_mismatch' });
    expect(await withSentinels(['data.bin'])).toMatchObject({ ok: false, reason: 'marker_mismatch' });
  });

  it('accepts an empty list of sentinels and names with spaces, dots and non-ASCII letters', async () => {
    await installAll();
    expect(await withSentinels([])).toMatchObject({ ok: true });
    fs.mkdirSync(path.join(runtime, cpuTorch.key, 'pkg dir', 'v1.2'), { recursive: true });
    fs.writeFileSync(path.join(runtime, cpuTorch.key, 'pkg dir', 'v1.2', 'modül.日本.py'), 'abc');
    expect(await withSentinels([{ path: 'pkg dir/v1.2/modül.日本.py', size: 3 }])).toMatchObject({ ok: true });
  });

  it('fails when current.json names other packs than this manifest (an app update)', async () => {
    await installAll();
    const file = path.join(runtime, 'current.json');
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    current.packs[1].id = '1'.repeat(16);
    fs.writeFileSync(file, JSON.stringify(current));
    expect(await quickCheck(runtime, manifest)).toMatchObject({ ok: false, reason: 'packs_changed' });
    fs.writeFileSync(file, JSON.stringify({ ...current, variant: 'gpu' }));
    expect(await quickCheck(runtime, manifest)).toMatchObject({ ok: false, reason: 'unknown_variant' });
  });

  it('scans which manifest packs are installed and how big the folders are', async () => {
    await extract(cpuBase);
    await extract(manifest.packs[manifestData.packs['ort-dml'].key]);
    const scan = await scanInstalled(runtime, manifest);
    expect([...scan.keys].sort()).toEqual([cpuBase.key, manifestData.packs['ort-dml'].key].sort());
    expect(scan.bytes).toBe(cpuBase.unpackedBytes + 3000);
  });
});

describe('current.json', () => {
  it('has the documented shape and is written without leftovers', async () => {
    await writeCurrent(runtime, manifest, 'dml');
    expect(JSON.parse(fs.readFileSync(path.join(runtime, 'current.json'), 'utf8'))).toEqual({
      schema: 1,
      variant: 'dml',
      engine: 'onnx',
      packs: [
        { kind: 'base', id: cpuBase.id, dir: cpuBase.key },
        { kind: 'ort-dml', id: manifestData.packs['ort-dml'].id, dir: manifestData.packs['ort-dml'].key },
      ],
    });
    expect(fs.readdirSync(runtime)).toEqual(['current.json']);
    await writeCurrent(runtime, manifest, 'cuda'); // replaces it
    expect((await readCurrent(runtime)).variant).toBe('cuda');
    expect(currentFor(manifest, 'cpu').engine).toBe('torch');
  });
});

describe('clean-up', () => {
  it('removes .tmp and .trash leftovers and nothing else', async () => {
    for (const name of ['.tmp-abc-1', '.trash-2', cpuBase.key, 'downloads']) fs.mkdirSync(path.join(runtime, name), { recursive: true });
    fs.writeFileSync(path.join(runtime, '.tmp-abc-1', 'big'), 'x');
    fs.writeFileSync(path.join(runtime, 'current.json'), '{}');
    expect(await cleanupLeftovers(runtime)).toBe(2);
    expect(fs.readdirSync(runtime).sort()).toEqual(['current.json', 'downloads', cpuBase.key].sort());
    expect(await cleanupLeftovers(path.join(root, 'nope'))).toBe(0);
  });

  it('lists and trashes only pack folders that are not kept', async () => {
    const other = manifest.packs[manifestData.packs['torch-cuda'].key];
    for (const name of [cpuBase.key, cpuTorch.key, other.key, 'downloads', 'notes', 'base-nothex0000000000']) {
      fs.mkdirSync(path.join(runtime, name), { recursive: true });
    }
    fs.writeFileSync(path.join(runtime, 'current.json'), '{}');
    const unused = await listUnusedPacks(runtime, new Set([cpuBase.key, cpuTorch.key]));
    expect(unused).toEqual([other.key]);
    expect(await trashPacks(runtime, [...unused, 'downloads', '../escape'], { sleep: noSleep })).toBe(1);
    expect(fs.readdirSync(runtime).sort()).toEqual(['base-nothex0000000000', 'current.json', 'downloads', 'notes', cpuBase.key, cpuTorch.key].sort());
  });
});

describe('matchLocalFiles', () => {
  const parts = manifestData.packs.base.parts;
  const bytes = manifestData.packs.base.buffers;

  it('matches by content, not by name', async () => {
    const odd = path.join(root, 'Download (1).bin');
    const other = path.join(root, 'renamed-part-two');
    fs.writeFileSync(odd, bytes[1]);
    fs.writeFileSync(other, bytes[0]);
    const progress = [];
    const matched = await matchLocalFiles({ files: [odd, other], parts, onBytes: (done, total) => progress.push([done, total]) });
    expect(matched.get(parts[0].name).path).toBe(other);
    expect(matched.get(parts[1].name).path).toBe(odd);
    expect(progress.at(-1)).toEqual([2100, 2100]);
  });

  it('does not match a file of the right size with other content, nor a file named like a part', async () => {
    const fake1 = path.join(root, parts[0].name); // the right name, wrong bytes
    fs.writeFileSync(fake1, Buffer.alloc(parts[0].size, 7));
    const small = path.join(root, 'small');
    fs.writeFileSync(small, 'hello');
    expect((await matchLocalFiles({ files: [fake1, small, path.join(root, 'missing')], parts })).size).toBe(0);
  });

  it('only hashes files whose size fits a part', async () => {
    const hashed = [];
    const small = path.join(root, 'small');
    const good = path.join(root, 'good');
    fs.writeFileSync(small, 'hello');
    fs.writeFileSync(good, bytes[0]);
    await matchLocalFiles({
      files: [small, good],
      parts,
      hash: async (file) => {
        hashed.push(path.basename(file));
        return { sha256: sha256(fs.readFileSync(file)) };
      },
    });
    expect(hashed).toEqual(['good']);
  });

  it('can be cancelled', async () => {
    const good = path.join(root, 'good');
    fs.writeFileSync(good, bytes[0]);
    const controller = new AbortController();
    controller.abort();
    await expect(matchLocalFiles({ files: [good], parts, signal: controller.signal })).rejects.toMatchObject({ code: 'cancelled' });
  });
});
