// @vitest-environment node
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createInstallerSpawner } from './spawnInstaller.js';

const FILE = 'C:\\data\\updates\\VBLIS-Setup-0.10.1.exe';
const ARGS = ['/S', '--updated'];
const RESOURCES = 'C:\\Program Files\\VBLIS\\resources';

// A fake child process: `outcome` is 'spawn' or an Error that is emitted as 'error'
function fakeSpawn(outcomes) {
  const calls = [];
  const children = [];
  const spawn = vi.fn((command, args, options) => {
    calls.push({ command, args, options });
    const outcome = outcomes.shift();
    if (outcome instanceof Error && outcome.sync) throw outcome;
    const child = new EventEmitter();
    child.unref = vi.fn();
    children.push(child);
    queueMicrotask(() => (outcome === 'spawn' ? child.emit('spawn') : child.emit('error', outcome)));
    return child;
  });
  return { spawn, calls, children };
}
const error = (code, extra = {}) => Object.assign(new Error(code), { code, ...extra });

describe('createInstallerSpawner', () => {
  it('starts the installer detached with no stdio, waits for the spawn event, then unrefs', async () => {
    const { spawn, calls, children } = fakeSpawn(['spawn']);
    const run = createInstallerSpawner({ spawn, existsSync: () => false, resourcesPath: RESOURCES });
    await expect(run(FILE, ARGS)).resolves.toBe(true);
    expect(calls).toEqual([{ command: FILE, args: ARGS, options: { detached: true, stdio: 'ignore', windowsHide: false } }]);
    expect(children[0].unref).toHaveBeenCalledTimes(1);
  });

  it('does not unref before the process exists', async () => {
    const { spawn, children } = fakeSpawn(['spawn']);
    const run = createInstallerSpawner({ spawn, existsSync: () => false, resourcesPath: RESOURCES });
    const pending = run(FILE, ARGS);
    expect(children[0].unref).not.toHaveBeenCalled();
    await pending;
    expect(children[0].unref).toHaveBeenCalled();
  });

  it('throws an error that is not about permission, without trying elevate.exe', async () => {
    const { spawn, calls } = fakeSpawn([error('ENOENT')]);
    const run = createInstallerSpawner({ spawn, existsSync: () => true, resourcesPath: RESOURCES });
    await expect(run(FILE, ARGS)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(calls).toHaveLength(1);
  });

  it.each(['EACCES', 'UNKNOWN'])('tries elevate.exe after %s when it exists', async (code) => {
    const { spawn, calls } = fakeSpawn([error(code), 'spawn']);
    const checked = [];
    const run = createInstallerSpawner({ spawn, existsSync: (file) => (checked.push(file), true), resourcesPath: RESOURCES });
    await expect(run(FILE, ARGS)).resolves.toBe(true);
    expect(checked).toEqual([path.join(RESOURCES, 'elevate.exe')]);
    expect(calls[1]).toEqual({ command: path.join(RESOURCES, 'elevate.exe'), args: [FILE, ...ARGS], options: { detached: true, stdio: 'ignore', windowsHide: false } });
  });

  it('throws the first error when elevate.exe is not there', async () => {
    const { spawn, calls } = fakeSpawn([error('EACCES')]);
    const run = createInstallerSpawner({ spawn, existsSync: () => false, resourcesPath: RESOURCES });
    await expect(run(FILE, ARGS)).rejects.toMatchObject({ code: 'EACCES' });
    expect(calls).toHaveLength(1);
  });

  it('throws the error of elevate.exe when that fails too', async () => {
    const { spawn } = fakeSpawn([error('EACCES'), error('EPERM')]);
    const run = createInstallerSpawner({ spawn, existsSync: () => true, resourcesPath: RESOURCES });
    await expect(run(FILE, ARGS)).rejects.toMatchObject({ code: 'EPERM' });
  });

  it('throws when spawn itself throws', async () => {
    const { spawn } = fakeSpawn([error('EINVAL', { sync: true })]);
    const run = createInstallerSpawner({ spawn, existsSync: () => false, resourcesPath: RESOURCES });
    await expect(run(FILE, ARGS)).rejects.toMatchObject({ code: 'EINVAL' });
  });

  it('has nothing to elevate with when there is no resources folder', async () => {
    const { spawn, calls } = fakeSpawn([error('EACCES')]);
    const run = createInstallerSpawner({ spawn, existsSync: () => true, resourcesPath: undefined });
    await expect(run(FILE, ARGS)).rejects.toMatchObject({ code: 'EACCES' });
    expect(calls).toHaveLength(1);
  });
});
