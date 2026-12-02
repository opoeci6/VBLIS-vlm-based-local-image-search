// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATE_CHANNEL, registerRuntimeIpc, requireVariant } from './ipc.js';
import { SourceError } from './source.js';
import { validateManifest } from './manifest.js';
import { makeManifest, makeTempDir, removeTempDir } from './test-helpers.js';

const CHANNELS = [
  'runtime:getState',
  'runtime:install',
  'runtime:cancel',
  'runtime:retry',
  'runtime:useLocalFiles',
  'runtime:repair',
  'runtime:switchVariant',
  'runtime:removeUnused',
  'runtime:restartBackend',
  'runtime:openLogFolder',
  'runtime:openDownloadPage',
  'runtime:copyLinks',
  'runtime:getDownloadSource',
  'runtime:setDownloadSource',
];

let root;
beforeEach(() => {
  root = makeTempDir();
});
afterEach(() => removeTempDir(root));

function setup(overrides = {}) {
  const manifest = validateManifest(makeManifest().raw);
  const manager = {
    manifest,
    getState: vi.fn(() => ({ phase: 'needs-setup' })),
    install: vi.fn(async () => ({ phase: 'downloading' })),
    cancel: vi.fn(() => ({})),
    retry: vi.fn(async () => ({})),
    useLocalFiles: vi.fn(async () => ({})),
    repair: vi.fn(async () => ({})),
    switchVariant: vi.fn(async () => ({})),
    removeUnused: vi.fn(async () => ({})),
    restartBackend: vi.fn(async () => ({})),
    openLogFolderPath: vi.fn(() => path.join(root, 'logs')),
    copyLinks: vi.fn(() => ['https://h/a', 'https://h/b']),
    getDownloadSource: vi.fn(() => ({ kind: 'github', url: null, baseUrl: 'https://h/' })),
    setDownloadSource: vi.fn((choice) => ({ kind: choice.kind, url: choice.url ?? null, baseUrl: 'https://h/' })),
    subscribe: vi.fn((callback) => {
      manager.listener = callback;
      return () => {};
    }),
    ...overrides,
  };
  const handlers = new Map();
  const handleTrusted = vi.fn((channel, handler) => handlers.set(channel, handler));
  const sent = [];
  const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (...args) => sent.push(args) } };
  const shell = { openPath: vi.fn(async () => ''), openExternal: vi.fn(async () => {}) };
  const clipboard = { writeText: vi.fn() };
  registerRuntimeIpc({ handleTrusted, manager, getWindow: () => win, shell, clipboard });
  const call = (channel, ...args) => handlers.get(channel)({}, ...args);
  return { manager, handlers, handleTrusted, sent, shell, clipboard, call, win };
}

describe('registration', () => {
  it('registers every channel through handleTrusted, and nothing else', () => {
    const { handlers, handleTrusted } = setup();
    expect([...handlers.keys()].sort()).toEqual([...CHANNELS].sort());
    expect(handleTrusted).toHaveBeenCalledTimes(CHANNELS.length);
  });

  it('sends every state change to the window, and survives a closed window', () => {
    const { manager, sent, win } = setup();
    manager.listener({ phase: 'running' });
    expect(sent).toEqual([[STATE_CHANNEL, { phase: 'running' }]]);
    expect(STATE_CHANNEL).toBe('runtime:state');
    win.isDestroyed = () => true;
    manager.listener({ phase: 'running' });
    expect(sent).toHaveLength(1);
  });
});

describe('arguments', () => {
  it('only accepts a variant that is a key of the manifest', async () => {
    const { call, manager } = setup();
    for (const bad of ['gpu', '', '__proto__', 'constructor', 'cpu ', null, undefined, 42, {}, ['cpu'], { toString: () => 'cpu' }]) {
      expect(() => call('runtime:install', bad), String(bad)).toThrow(/Unknown runtime variant/);
      expect(() => call('runtime:switchVariant', bad), String(bad)).toThrow(/Unknown runtime variant/);
    }
    expect(manager.install).not.toHaveBeenCalled();
    expect(manager.switchVariant).not.toHaveBeenCalled();
    await call('runtime:install', 'dml');
    await call('runtime:switchVariant', 'cuda');
    expect(manager.install).toHaveBeenCalledWith('dml');
    expect(manager.switchVariant).toHaveBeenCalledWith('cuda');
  });

  it('takes no variant, or a valid one, for the local files and the links', async () => {
    const { call, manager } = setup();
    await call('runtime:useLocalFiles');
    await call('runtime:useLocalFiles', null);
    await call('runtime:useLocalFiles', 'cpu');
    expect(manager.useLocalFiles.mock.calls).toEqual([[undefined], [undefined], ['cpu']]);
    expect(() => call('runtime:useLocalFiles', 'nope')).toThrow(/Unknown runtime variant/);
    expect(() => call('runtime:copyLinks', 'nope')).toThrow(/Unknown runtime variant/);
  });

  it('ignores any path or address the page might send along', async () => {
    const { call, manager, shell } = setup();
    await call('runtime:install', 'cpu', 'C:\\evil', 'https://evil.example.com/');
    await call('runtime:openDownloadPage', 'https://evil.example.com/');
    await call('runtime:openLogFolder', 'C:\\Windows');
    expect(manager.install).toHaveBeenCalledWith('cpu');
    expect(shell.openExternal).toHaveBeenCalledWith('https://github.com/example/example/releases/tag/runtime-packs');
    expect(shell.openPath).toHaveBeenCalledWith(path.join(root, 'logs'));
  });

  it('requireVariant works on the manifest keys only', () => {
    const { manifest } = setup().manager;
    expect(requireVariant(manifest, 'cuda')).toBe('cuda');
    expect(() => requireVariant(manifest, 'hasOwnProperty')).toThrow();
  });
});

describe('commands', () => {
  it('passes the simple commands through and returns the state', async () => {
    const { call, manager } = setup();
    expect(await call('runtime:getState')).toEqual({ phase: 'needs-setup' });
    await call('runtime:cancel');
    await call('runtime:retry');
    await call('runtime:repair');
    await call('runtime:removeUnused');
    await call('runtime:restartBackend');
    expect(manager.cancel).toHaveBeenCalled();
    expect(manager.retry).toHaveBeenCalled();
    expect(manager.repair).toHaveBeenCalled();
    expect(manager.removeUnused).toHaveBeenCalled();
    expect(manager.restartBackend).toHaveBeenCalled();
  });

  it('opens the log folder (creating it) and reports failure', async () => {
    const { call, shell } = setup();
    expect(await call('runtime:openLogFolder')).toEqual({ success: true });
    expect(fs.existsSync(path.join(root, 'logs'))).toBe(true);
    shell.openPath.mockResolvedValueOnce('Access denied');
    expect(await call('runtime:openLogFolder')).toEqual({ success: false });
    const none = setup({ openLogFolderPath: () => null });
    expect(await none.call('runtime:openLogFolder')).toEqual({ success: false });
  });

  it('opens only the release page of the manifest', async () => {
    const { call, shell } = setup();
    expect(await call('runtime:openDownloadPage')).toEqual({ success: true });
    expect(shell.openExternal).toHaveBeenCalledTimes(1);
    const none = setup({ manifest: null });
    expect(await none.call('runtime:openDownloadPage')).toEqual({ success: false });
    expect(none.shell.openExternal).not.toHaveBeenCalled();
  });

  it('copies one link per line, and reports when there is nothing to copy', async () => {
    const { call, clipboard, manager } = setup();
    expect(await call('runtime:copyLinks', 'cpu')).toEqual({ success: true, count: 2 });
    expect(clipboard.writeText).toHaveBeenCalledWith('https://h/a\nhttps://h/b');
    manager.copyLinks.mockReturnValueOnce([]);
    expect(await call('runtime:copyLinks')).toEqual({ success: false, count: 0 });
    expect(clipboard.writeText).toHaveBeenCalledTimes(1);
  });

  it('validates the download source and answers with a result object', async () => {
    const { call, manager } = setup();
    expect(await call('runtime:getDownloadSource')).toMatchObject({ kind: 'github' });
    expect(await call('runtime:setDownloadSource', { kind: 'custom', url: 'https://m.example.com/' })).toMatchObject({
      success: true,
      downloadSource: { kind: 'custom' },
    });
    manager.setDownloadSource.mockImplementationOnce(() => {
      throw new SourceError('The address must start with https://');
    });
    expect(await call('runtime:setDownloadSource', { kind: 'custom', url: 'http://evil.example.com/' })).toEqual({
      success: false,
      error: 'invalid_url',
      detail: 'The address must start with https://',
    });
    manager.setDownloadSource.mockImplementationOnce(() => {
      throw new Error('disk exploded');
    });
    expect(() => call('runtime:setDownloadSource', { kind: 'github' })).toThrow('disk exploded');
  });
});
