// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RotatingLog, buildBackendEnv, cleanLogLine, createBackend, devLaunchSpec, runtimeLaunchSpec } from './backend.js';
import { makeTempDir, removeTempDir } from './test-helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(HERE, 'fake-backend.mjs');
const quiet = { log() {}, error() {}, warn() {} };

vi.setConfig({ testTimeout: 60_000 });

let dir;
beforeEach(() => {
  dir = makeTempDir();
});
afterEach(() => removeTempDir(dir));

const waitFor = async (check, timeoutMs = 30_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

const spec = (script, env = {}) => ({ command: process.execPath, args: [script], cwd: dir, env: { ...process.env, VBLIS_DATA_DIR: dir, ...env } });

describe('launch specs', () => {
  it('builds the environment the backend has always had, plus the data and web folders', () => {
    const env = buildBackendEnv({ baseEnv: { PATH: 'x' }, token: 't0k', dataDir: 'D:\\data', webDir: 'C:\\app\\web' });
    expect(env).toEqual({ PATH: 'x', VBLIS_API_TOKEN: 't0k', VBLIS_EXIT_WITH_PARENT: '1', VBLIS_DATA_DIR: 'D:\\data', VBLIS_WEB_DIR: 'C:\\app\\web' });
    expect(buildBackendEnv({ baseEnv: {}, token: 'a' })).toEqual({ VBLIS_API_TOKEN: 'a', VBLIS_EXIT_WITH_PARENT: '1' });
  });

  it('starts the dev venv like before (cwd = the venv Scripts folder)', () => {
    const result = devLaunchSpec({ apiDir: path.join('repo', 'api'), env: { A: '1' } });
    expect(result.command).toBe(path.join('repo', 'api', '.venv', 'Scripts', 'python.exe'));
    expect(result.args).toEqual([path.join('repo', 'api', 'main.py')]);
    expect(result.cwd).toBe(path.dirname(result.command));
  });

  it('starts runtime_boot.py with the packs in the environment, base first', () => {
    const result = runtimeLaunchSpec({
      python: 'python.exe',
      apiDir: 'api',
      runtimeDir: 'rt',
      packs: [{ dir: 'base-a' }, { dir: 'torch-cpu-b' }],
      engine: 'torch',
      variant: 'cpu',
      env: { VBLIS_API_TOKEN: 't', VBLIS_PACK_IDS: 'stale' },
    });
    expect(result.args).toEqual(['-I', '-B', '-u', path.join('api', 'runtime_boot.py')]);
    expect(result.cwd).toBe('api');
    expect(result.env).toMatchObject({
      VBLIS_RUNTIME_DIR: 'rt',
      VBLIS_PACKS: 'base-a;torch-cpu-b',
      VBLIS_ENGINE: 'torch',
      VBLIS_RUNTIME_VARIANT: 'cpu',
      VBLIS_API_TOKEN: 't',
    });
    expect(Object.hasOwn(result.env, 'VBLIS_PACK_IDS')).toBe(false);
  });

  it('keeps a ";" or a non-ASCII letter in the runtime folder out of the pack list', () => {
    const runtimeDir = path.join('D:', 'da;ta ü 日本', 'runtime');
    const result = runtimeLaunchSpec({ python: 'p', apiDir: 'api', runtimeDir, packs: [{ dir: 'base-0123456789abcdef' }, { dir: 'ort-dml-fedcba9876543210' }], engine: 'onnx', variant: 'dml', env: {} });
    expect(result.env.VBLIS_RUNTIME_DIR).toBe(runtimeDir);
    expect(result.env.VBLIS_PACKS.split(';')).toEqual(['base-0123456789abcdef', 'ort-dml-fedcba9876543210']);
  });
});

describe('RotatingLog', () => {
  it('keeps at most maxFiles files of at most maxBytes', () => {
    const log = new RotatingLog({ dir, maxBytes: 1000, maxFiles: 3, flushMs: 1000 });
    for (let i = 0; i < 40; i += 1) {
      log.write(`${String(i).padStart(3, '0')} ${'x'.repeat(96)}\n`);
      log.flush();
    }
    const names = fs.readdirSync(dir).sort();
    expect(names).toEqual(['backend.log', 'backend.log.1', 'backend.log.2']);
    for (const name of names) expect(fs.statSync(path.join(dir, name)).size).toBeLessThanOrEqual(1000);
    expect(fs.readFileSync(path.join(dir, 'backend.log'), 'utf8')).toContain('039 '); // the newest line is in the current file
  });

  it('splits one big write over several files', () => {
    const log = new RotatingLog({ dir, maxBytes: 100, maxFiles: 5, flushMs: 1000 });
    log.write('y'.repeat(350));
    log.flush();
    expect(fs.readdirSync(dir).sort()).toEqual(['backend.log', 'backend.log.1', 'backend.log.2', 'backend.log.3']);
  });

  it('continues an existing file', () => {
    fs.writeFileSync(path.join(dir, 'backend.log'), 'old\n');
    const log = new RotatingLog({ dir, flushMs: 1000 });
    log.write('new\n');
    log.flush();
    expect(fs.readFileSync(path.join(dir, 'backend.log'), 'utf8')).toBe('old\nnew\n');
  });

  it('never throws when the folder can not be written', () => {
    const blocker = path.join(dir, 'file');
    fs.writeFileSync(blocker, '');
    const log = new RotatingLog({ dir: path.join(blocker, 'logs') });
    log.write('x');
    expect(() => log.flush()).not.toThrow();
  });
});

describe('createBackend', () => {
  it('runs the process, logs its output to backend.log and keeps a tail of 200 lines', async () => {
    const script = path.join(dir, 'chatty.mjs');
    fs.writeFileSync(
      script,
      "for (let i = 1; i <= 500; i++) console.log('line ' + i); console.error('an error line'); process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); setInterval(() => {}, 1000);",
    );
    const logDir = path.join(dir, 'logs');
    const backend = createBackend({ logDir, console: quiet, flushMs: 20 });
    backend.start(spec(script));
    expect(backend.isRunning()).toBe(true);
    await waitFor(() => backend.logTail().includes('an error line'));
    await waitFor(() => backend.logTail().includes('line 500'));
    expect(backend.logTail()).toHaveLength(200);
    await backend.stop();
    expect(backend.isRunning()).toBe(false);
    const written = fs.readFileSync(path.join(logDir, 'backend.log'), 'utf8');
    expect(written).toContain('--- backend start');
    expect(written).toContain('line 1\n');
    expect(written).toContain('line 500');
    expect(written).toContain('--- backend exit');
  });

  // A fake child process whose output we control chunk by chunk
  function scriptedProcess() {
    const proc = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, stdin: null, stdout: new EventEmitter(), stderr: new EventEmitter(), kill() {} });
    return proc;
  }

  it.each([
    ['an error event', false],
    ['a spawn that throws', true],
  ])('reports a Python that Windows refuses to start with an errorCode and the reason (%s)', async (_name, sync) => {
    const error = Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
    const proc = scriptedProcess();
    const exits = [];
    const startReason = vi.fn(async () => 'An Application Control policy has blocked this file.');
    const backend = createBackend({
      console: quiet,
      startReason,
      spawn: () => {
        if (sync) throw error;
        queueMicrotask(() => proc.emit('error', error));
        return proc;
      },
      onExit: (info) => exits.push(info),
    });
    backend.start({ command: 'D:\\py\\python.exe', args: [], cwd: dir, env: {} });
    await waitFor(() => exits.length > 0);
    const detail = 'Could not start D:\\py\\python.exe: spawn UNKNOWN Windows said: An Application Control policy has blocked this file.';
    expect(exits).toEqual([{ code: null, signal: null, error: detail, errorCode: 'python_blocked', logTail: [detail] }]);
    expect(startReason).toHaveBeenCalledWith({ python: 'D:\\py\\python.exe' });
  });

  it('reports a missing Python as python_missing', async () => {
    const proc = scriptedProcess();
    const exits = [];
    const backend = createBackend({
      console: quiet,
      startReason: async () => 'never asked',
      spawn: () => {
        queueMicrotask(() => proc.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })));
        return proc;
      },
      onExit: (info) => exits.push(info),
    });
    backend.start({ command: 'p.exe', args: [], cwd: dir, env: {} });
    await waitFor(() => exits.length > 0);
    expect(exits[0]).toMatchObject({ errorCode: 'python_missing', error: 'Could not start p.exe: spawn ENOENT' });
  });

  it('keeps a character that arrives in two chunks whole, in the tail and in the log file', async () => {
    const proc = scriptedProcess();
    const logDir = path.join(dir, 'logs');
    const backend = createBackend({ console: quiet, spawn: () => proc, logDir, flushMs: 10 });
    backend.start({ command: 'x', args: [], cwd: dir, env: {} });
    const bytes = Buffer.from('start 日本語 and 😀 emoji\nsecond line é\n', 'utf8');
    // cut in the middle of the first Japanese character, and in the middle of the emoji
    const cut1 = bytes.indexOf(Buffer.from('日')) + 1;
    const cut2 = bytes.indexOf(Buffer.from('😀')) + 2;
    proc.stdout.emit('data', bytes.subarray(0, cut1));
    proc.stdout.emit('data', bytes.subarray(cut1, cut2));
    proc.stdout.emit('data', bytes.subarray(cut2));
    // the other stream is decoded on its own: a half character there must not mix with stdout's
    const err = Buffer.from('fehler ü\n', 'utf8');
    proc.stderr.emit('data', err.subarray(0, err.indexOf(Buffer.from('ü')) + 1));
    proc.stdout.emit('data', Buffer.from('plain\n'));
    proc.stderr.emit('data', err.subarray(err.indexOf(Buffer.from('ü')) + 1));
    expect(backend.logTail()).toEqual(['start 日本語 and 😀 emoji', 'second line é', 'plain', 'fehler ü']);
    proc.exitCode = 0;
    proc.emit('exit', 0, null);
    // the file holds the bytes exactly as they came, not a decoded copy
    const written = fs.readFileSync(path.join(logDir, 'backend.log'));
    expect(written.includes(bytes)).toBe(true);
    expect(written.includes(Buffer.from([0xc3, 0x70]))).toBe(true); // the first half of the u-umlaut from stderr, then stdout's "p": the raw order is kept
  });

  it('completes a character left open when the process ends', async () => {
    const proc = scriptedProcess();
    const backend = createBackend({ console: quiet, spawn: () => proc });
    backend.start({ command: 'x', args: [], cwd: dir, env: {} });
    proc.stdout.emit('data', Buffer.from([0x61, 0xe6, 0x97]));
    proc.exitCode = 0;
    proc.emit('exit', 0, null);
    expect(backend.logTail()).toHaveLength(1);
    expect(backend.logTail()[0].startsWith('a')).toBe(true);
  });

  it('keeps the tail readable: no colour codes, and of a progress bar only its last state', async () => {
    const proc = scriptedProcess();
    const logDir = path.join(dir, 'logs');
    const backend = createBackend({ console: quiet, spawn: () => proc, logDir, flushMs: 10 });
    backend.start({ command: 'x', args: [], cwd: dir, env: {} });
    const colour = '\x1b[1mCLIPModel LOAD REPORT\x1b[0m from: x\n';
    proc.stderr.emit('data', Buffer.from(colour));
    proc.stderr.emit('data', Buffer.from('Loading weights:   0%|          | 0/398\rLoading weights: 100%|##########| 398/398\n'));
    proc.stdout.emit('data', Buffer.from('plain line\r\n'));
    expect(backend.logTail()).toEqual(['CLIPModel LOAD REPORT from: x', 'Loading weights: 100%|##########| 398/398', 'plain line']);
    proc.exitCode = 0;
    proc.emit('exit', 0, null);
    // backend.log keeps the raw bytes
    await waitFor(() => fs.existsSync(path.join(logDir, 'backend.log')) && fs.readFileSync(path.join(logDir, 'backend.log')).includes(Buffer.from(colour)));
  });

  it('cleans single lines like a terminal shows them', () => {
    expect(cleanLogLine('\x1b[31mred\x1b[0m and \x1b[2Kcleared')).toBe('red and cleared');
    expect(cleanLogLine('first\rsecond\rthird')).toBe('third');
    expect(cleanLogLine('\rredrawn\r')).toBe('redrawn');
    expect(cleanLogLine('\r')).toBe('');
    expect(cleanLogLine('nothing to do: 100% [x]')).toBe('nothing to do: 100% [x]');
  });

  it('hands the environment to the process', async () => {
    const backend = createBackend({ console: quiet });
    backend.start(spec(FAKE, { VBLIS_PACKS: 'a;b', VBLIS_EXIT_WITH_PARENT: '1', VBLIS_RUNTIME_DIR: path.join(dir, 'da;ta ü 日本') }));
    await waitFor(() => fs.existsSync(path.join(dir, 'backend-env.json')));
    await waitFor(() => backend.logTail().includes('fake backend started'));
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'backend-env.json'), 'utf8'))).toMatchObject({ VBLIS_PACKS: 'a;b', VBLIS_EXIT_WITH_PARENT: '1', VBLIS_RUNTIME_DIR: path.join(dir, 'da;ta ü 日本') });
    await backend.stop();
  });

  it('reports an exit it did not ask for, with the exit code and the log tail', async () => {
    const exits = [];
    const backend = createBackend({ console: quiet, onExit: (info) => exits.push(info) });
    backend.start(spec(FAKE, { FAKE_BACKEND_MODE: 'exit:3' }));
    await waitFor(() => exits.length > 0);
    expect(exits[0]).toMatchObject({ code: 3, error: null });
    expect(exits[0].logTail).toContain('[Runtime] the packs do not match');
    expect(backend.isRunning()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(exits).toHaveLength(1);
  });

  it('does not report an exit it asked for, and waits for it', async () => {
    const exits = [];
    const backend = createBackend({ console: quiet, onExit: (info) => exits.push(info) });
    backend.start(spec(FAKE));
    await waitFor(() => backend.logTail().includes('fake backend started'));
    await backend.stop();
    expect(backend.isRunning()).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(exits).toEqual([]);
    backend.start(spec(FAKE)); // can start again
    expect(backend.isRunning()).toBe(true);
    await backend.stop();
  });

  it('refuses to start twice', async () => {
    const backend = createBackend({ console: quiet });
    backend.start(spec(FAKE));
    expect(() => backend.start(spec(FAKE))).toThrow();
    await backend.stop();
  });

  it('reports a program that does not exist', async () => {
    const exits = [];
    const backend = createBackend({ console: quiet, onExit: (info) => exits.push(info) });
    backend.start({ command: path.join(dir, 'no-such-python.exe'), args: [], cwd: dir, env: process.env });
    await waitFor(() => exits.length > 0);
    expect(exits[0].code).toBeNull();
    expect(exits[0].error).toMatch(/ENOENT|no-such-python/);
  });

  it('stops waiting after the timeout when a process will not die', async () => {
    const stubborn = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, stdin: null, stdout: null, stderr: null, kill() {} });
    const backend = createBackend({ console: quiet, spawn: () => stubborn, stopTimeoutMs: 50 });
    backend.start({ command: 'x', args: [], cwd: dir, env: {} });
    const started = Date.now();
    await backend.stop();
    expect(Date.now() - started).toBeLessThan(30_000); // it returned (the timeout was 50 ms) instead of waiting for ever
  });
});
