// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { STATE_CHANNEL, registerUpdatesIpc } from './ipc.js';

const CHANNELS = ['updates:getState', 'updates:check', 'updates:install', 'updates:openReleasePage'];

function setup({ window = 'ok' } = {}) {
  const updater = {
    getState: vi.fn(() => ({ phase: 'idle' })),
    check: vi.fn(async () => ({ phase: 'checking' })),
    install: vi.fn(async () => ({ phase: 'installing' })),
    openReleasePage: vi.fn(async () => true),
    subscribe: vi.fn((callback) => {
      updater.listener = callback;
      return unsubscribe;
    }),
  };
  const unsubscribe = vi.fn();
  const handlers = new Map();
  const handleTrusted = vi.fn((channel, handler) => handlers.set(channel, handler));
  const sent = [];
  const win = {
    isDestroyed: () => window === 'destroyed',
    webContents: { isDestroyed: () => window === 'contents-destroyed', send: (...args) => sent.push(args) },
  };
  const result = registerUpdatesIpc({ handleTrusted, updater, getWindow: () => (window === 'none' ? null : win) });
  const call = (channel, ...args) => handlers.get(channel)({ sender: 'event' }, ...args);
  return { updater, handlers, handleTrusted, sent, call, result, unsubscribe };
}

describe('registration', () => {
  it('registers exactly these channels, all through handleTrusted', () => {
    const { handlers, handleTrusted } = setup();
    expect([...handlers.keys()].sort()).toEqual([...CHANNELS].sort());
    expect(handleTrusted).toHaveBeenCalledTimes(CHANNELS.length);
  });

  it('returns the unsubscribe function of the updater', () => {
    const { result, unsubscribe } = setup();
    result();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});

describe('commands', () => {
  it('passes the updater state through', async () => {
    const { call, updater } = setup();
    expect(await call('updates:getState')).toEqual({ phase: 'idle' });
    expect(await call('updates:check')).toEqual({ phase: 'checking' });
    expect(await call('updates:install')).toEqual({ phase: 'installing' });
    expect(updater.check).toHaveBeenCalledTimes(1);
    expect(updater.install).toHaveBeenCalledTimes(1);
  });

  it('answers {success} for the release page', async () => {
    const { call, updater } = setup();
    expect(await call('updates:openReleasePage')).toEqual({ success: true });
    updater.openReleasePage.mockResolvedValueOnce(false);
    expect(await call('updates:openReleasePage')).toEqual({ success: false });
  });

  it('never hands anything the renderer sent to the updater', async () => {
    const { call, updater } = setup();
    const hostile = ['https://evil.example/x.exe', { url: 'file:///c:/windows/system32/cmd.exe' }, 42, null];
    for (const channel of CHANNELS) await call(channel, ...hostile);
    for (const fn of [updater.getState, updater.check, updater.install, updater.openReleasePage]) {
      expect(fn).toHaveBeenCalledTimes(1);
      expect(fn.mock.calls[0]).toEqual([]);
    }
  });
});

describe('state push', () => {
  it('sends every state to the window on updates:state', () => {
    const { updater, sent } = setup();
    updater.listener({ phase: 'checking' });
    updater.listener({ phase: 'idle' });
    expect(STATE_CHANNEL).toBe('updates:state');
    expect(sent).toEqual([
      ['updates:state', { phase: 'checking' }],
      ['updates:state', { phase: 'idle' }],
    ]);
  });

  it.each(['none', 'destroyed', 'contents-destroyed'])('sends nothing when the window is %s', (window) => {
    const { updater, sent } = setup({ window });
    expect(() => updater.listener({ phase: 'idle' })).not.toThrow();
    expect(sent).toEqual([]);
  });
});
