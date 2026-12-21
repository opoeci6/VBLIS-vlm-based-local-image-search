// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { STATE_CHANNEL, registerUpdatesIpc } from './ipc.js';

const CHANNELS = ['updates:getState', 'updates:check', 'updates:download', 'updates:cancel', 'updates:install', 'updates:openReleasePage'];

function setup({ window = 'ok' } = {}) {
  const updater = {
    getState: vi.fn(() => ({ phase: 'idle' })),
    check: vi.fn(async () => ({ phase: 'checking' })),
    download: vi.fn(async () => ({ phase: 'downloading' })),
    cancel: vi.fn(async () => ({ phase: 'available' })),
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
    expect(await call('updates:download')).toEqual({ phase: 'downloading' });
    expect(await call('updates:cancel')).toEqual({ phase: 'available' });
    expect(await call('updates:install')).toEqual({ phase: 'installing' });
    expect(updater.check).toHaveBeenCalledTimes(1);
    expect(updater.download).toHaveBeenCalledTimes(1);
    expect(updater.cancel).toHaveBeenCalledTimes(1);
    expect(updater.install).toHaveBeenCalledTimes(1);
  });

  it('answers {success} for the release page', async () => {
    const { call, updater } = setup();
    expect(await call('updates:openReleasePage')).toEqual({ success: true });
    updater.openReleasePage.mockResolvedValueOnce(false);
    expect(await call('updates:openReleasePage')).toEqual({ success: false });
  });

  it('registers download and cancel through handleTrusted, so a page that is not ours cannot call them', async () => {
    // handleTrusted of main.js throws for a sender that is not our page, before the handler runs
    const updater = {
      getState: vi.fn(),
      check: vi.fn(),
      download: vi.fn(),
      cancel: vi.fn(),
      install: vi.fn(),
      openReleasePage: vi.fn(),
      subscribe: vi.fn(() => () => {}),
    };
    const handlers = new Map();
    const handleTrusted = (channel, handler) =>
      handlers.set(channel, (event, ...args) => {
        if (!event.trusted) throw new Error(`Blocked IPC "${channel}" from an untrusted page`);
        return handler(event, ...args);
      });
    registerUpdatesIpc({ handleTrusted, updater, getWindow: () => null });
    for (const channel of ['updates:download', 'updates:cancel']) {
      expect(() => handlers.get(channel)({ trusted: false })).toThrow('untrusted');
    }
    expect(updater.download).not.toHaveBeenCalled();
    expect(updater.cancel).not.toHaveBeenCalled();
    handlers.get('updates:download')({ trusted: true }, 'ignored');
    handlers.get('updates:cancel')({ trusted: true }, 'ignored');
    expect(updater.download).toHaveBeenCalledWith();
    expect(updater.cancel).toHaveBeenCalledWith();
  });

  it('never hands anything the renderer sent to the updater', async () => {
    const { call, updater } = setup();
    const hostile = ['https://evil.example/x.exe', { url: 'file:///c:/windows/system32/cmd.exe' }, 42, null];
    for (const channel of CHANNELS) await call(channel, ...hostile);
    for (const fn of [updater.getState, updater.check, updater.download, updater.cancel, updater.install, updater.openReleasePage]) {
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
