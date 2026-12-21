import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { SessionContext } from '../session/sessionContext';
import { requestJson } from '../utils/serverRequest';
import {
  DISABLED_STATE,
  LAST_CHECK_STORAGE_KEY,
  SCHEDULE_STORAGE_KEY,
  hasUpdateAvailable,
  mapServerState,
  useAppUpdates
} from './useAppUpdates';

vi.mock('../utils/serverRequest', () => ({ requestJson: vi.fn() }));

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const makeState = (overrides = {}) => ({
  version: '0.10.1', kind: 'installer', phase: 'idle', latest: null, progress: null, error: null, checkedAt: null, ...overrides
});
const LATEST = { version: '0.10.2', publishedAt: '2026-12-20T10:00:00Z', installerBytes: 1000, packsBytes: 0 };

// window.electronAPI.updates with spies; `emit` pushes a state like the main process.
const installUpdatesApi = (initial = makeState()) => {
  const listeners = new Set();
  const unsubscribe = vi.fn();
  const api = {
    getState: vi.fn(() => Promise.resolve(initial)),
    check: vi.fn(() => Promise.resolve()),
    install: vi.fn(() => Promise.resolve()),
    download: vi.fn(() => Promise.resolve()),
    cancel: vi.fn(() => Promise.resolve()),
    openReleasePage: vi.fn(() => Promise.resolve()),
    onState: vi.fn((callback) => {
      listeners.add(callback);
      return () => { unsubscribe(); listeners.delete(callback); };
    })
  };
  window.electronAPI = { updates: api };
  return { api, unsubscribe, listeners, emit: (state) => act(() => { listeners.forEach((callback) => callback(state)); }) };
};

const session = (overrides) => ({ mode: 'network', isOwner: true, ...overrides });
const wrapperFor = (value) => {
  const Wrapper = ({ children }) => <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
  return Wrapper;
};
const renderUpdates = (value) => renderHook(() => useAppUpdates(), value ? { wrapper: wrapperFor(value) } : undefined);
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

const serverAnswer = (overrides = {}) => ({
  ok: true,
  data: { version: '0.10.1', latest: null, checked_at: null, error: null, ...overrides }
});

beforeEach(() => {
  localStorage.clear();
  requestJson.mockReset();
});

afterEach(() => {
  cleanup();
  delete window.electronAPI;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useAppUpdates: desktop transport', () => {
  it('reads the first state, follows the pushed states and unsubscribes on unmount', async () => {
    const { api, emit, unsubscribe } = installUpdatesApi(makeState({ checkedAt: '2026-12-14T08:00:00Z' }));
    const { result, unmount } = renderUpdates();
    expect(result.current.enabled).toBe(true);
    await flush();
    expect(result.current.state.version).toBe('0.10.1');
    expect(result.current.state.checkedAt).toBe('2026-12-14T08:00:00Z');

    emit(makeState({ phase: 'downloading', latest: LATEST, progress: { bytesDone: 5, bytesTotal: 10 } }));
    expect(result.current.state.phase).toBe('downloading');
    expect(result.current.state.progress).toEqual({ bytesDone: 5, bytesTotal: 10 });

    expect(api.onState).toHaveBeenCalledTimes(1);
    unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('keeps a pushed state when the first read answers later', async () => {
    let resolveFirst;
    const { api, emit } = installUpdatesApi();
    api.getState.mockReturnValue(new Promise((resolve) => { resolveFirst = resolve; }));
    const { result } = renderUpdates();
    await flush();
    emit(makeState({ phase: 'ready', latest: LATEST }));
    await act(async () => { resolveFirst(makeState({ phase: 'idle' })); });
    expect(result.current.state.phase).toBe('ready');
  });

  it('runs the actions through the bridge', async () => {
    const { api } = installUpdatesApi();
    const { result } = renderUpdates();
    await flush();
    await act(async () => { await result.current.check(); });
    await act(async () => { await result.current.install(); });
    await act(async () => { await result.current.download(); });
    await act(async () => { await result.current.cancel(); });
    await act(async () => { await result.current.openReleasePage(); });
    expect(api.check).toHaveBeenCalledTimes(1);
    expect(api.install).toHaveBeenCalledTimes(1);
    expect(api.download).toHaveBeenCalledTimes(1);
    expect(api.cancel).toHaveBeenCalledTimes(1);
    expect(api.openReleasePage).toHaveBeenCalledTimes(1);
    expect(requestJson).not.toHaveBeenCalled();
  });

  it('follows the states a download and a cancel push', async () => {
    const { api, emit } = installUpdatesApi(makeState({ phase: 'available', latest: LATEST }));
    const { result } = renderUpdates();
    await flush();
    await act(async () => { await result.current.download(); });
    emit(makeState({ phase: 'downloading', latest: LATEST, progress: { bytesDone: 1, bytesTotal: 10 } }));
    expect(result.current.state.phase).toBe('downloading');
    await act(async () => { await result.current.cancel(); });
    emit(makeState({ phase: 'available', latest: LATEST }));
    expect(result.current.state.phase).toBe('available');
    expect(api.download).toHaveBeenCalledTimes(1);
    expect(api.cancel).toHaveBeenCalledTimes(1);
  });

  it('keeps working with a bridge from an older build that has no download or cancel', async () => {
    const { api } = installUpdatesApi();
    delete api.download;
    delete api.cancel;
    const { result } = renderUpdates();
    await flush();
    await act(async () => { await result.current.download(); });
    await act(async () => { await result.current.cancel(); });
    expect(result.current.enabled).toBe(true);
  });

  it('does not throw when the bridge rejects', async () => {
    const { api } = installUpdatesApi();
    api.check.mockRejectedValue(new Error('x'));
    api.install.mockRejectedValue(new Error('x'));
    api.download.mockRejectedValue(new Error('x'));
    api.cancel.mockRejectedValue(new Error('x'));
    const { result } = renderUpdates();
    await flush();
    await act(async () => { await result.current.check(); });
    await act(async () => { await result.current.install(); });
    await act(async () => { await result.current.download(); });
    await act(async () => { await result.current.cancel(); });
  });

  it('prefers the desktop bridge to the server', async () => {
    installUpdatesApi();
    const { result } = renderUpdates(session());
    await flush();
    expect(requestJson).not.toHaveBeenCalled();
    expect(result.current.state.kind).toBe('installer');
  });
});

describe('useAppUpdates: server transport', () => {
  it('reads GET /app/updates for the owner and maps it to the desktop shape', async () => {
    requestJson.mockResolvedValue(serverAnswer({
      latest: { version: '0.10.2', published_at: '2026-12-20T10:00:00Z', url: 'https://github.com/o/r/releases/tag/v0.10.2' },
      checked_at: '2026-12-21T10:00:00Z'
    }));
    const { result } = renderUpdates(session());
    expect(result.current.enabled).toBe(true);
    await flush();
    expect(requestJson).toHaveBeenCalledWith('GET', '/app/updates');
    expect(result.current.state).toEqual({
      version: '0.10.1',
      kind: 'server',
      phase: 'available',
      latest: { version: '0.10.2', publishedAt: '2026-12-20T10:00:00Z', installerBytes: null, packsBytes: null, notes: null, url: 'https://github.com/o/r/releases/tag/v0.10.2' },
      progress: null,
      error: null,
      checkedAt: '2026-12-21T10:00:00Z'
    });
  });

  it('asks GitHub first with check=1 and shows the answer', async () => {
    requestJson.mockResolvedValueOnce(serverAnswer());
    const { result } = renderUpdates(session());
    await flush();
    requestJson.mockResolvedValueOnce(serverAnswer({ error: 'offline' }));
    await act(async () => { await result.current.check(); });
    expect(requestJson).toHaveBeenLastCalledWith('GET', '/app/updates?check=1');
    expect(result.current.state.phase).toBe('error');
    expect(result.current.state.error).toEqual({ code: 'offline' });
  });

  it('shows checking while the server asks GitHub', async () => {
    requestJson.mockResolvedValueOnce(serverAnswer());
    const { result } = renderUpdates(session());
    await flush();
    let finish;
    requestJson.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    let pending;
    act(() => { pending = result.current.check(); });
    expect(result.current.state.phase).toBe('checking');
    await act(async () => { finish(serverAnswer()); await pending; });
    expect(result.current.state.phase).toBe('idle');
  });

  it('says unavailable, keeping what it knew, when the server cannot be asked', async () => {
    requestJson.mockResolvedValueOnce(serverAnswer({ latest: { version: '0.10.2', url: 'https://github.com/o/r/x' } }));
    const { result } = renderUpdates(session());
    await flush();
    requestJson.mockResolvedValueOnce({ ok: false, status: 0, code: null, message: 'x' });
    await act(async () => { await result.current.check(); });
    expect(result.current.state.latest.version).toBe('0.10.2');
    expect(result.current.state.error).toEqual({ code: 'unavailable' });
    expect(hasUpdateAvailable(result.current.state)).toBe(true);
  });

  it('opens the release page of github.com in a new window without opener, and nothing else', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    requestJson.mockResolvedValueOnce(serverAnswer({ latest: { version: '0.10.2', url: 'https://github.com/o/r/releases/tag/v0.10.2' } }));
    const { result } = renderUpdates(session());
    await flush();
    await act(async () => { await result.current.openReleasePage(); });
    expect(open).toHaveBeenCalledWith('https://github.com/o/r/releases/tag/v0.10.2', '_blank', 'noopener,noreferrer');

    open.mockClear();
    requestJson.mockResolvedValueOnce(serverAnswer({ latest: { version: '0.10.3', url: 'https://evil.example/github.com/' } }));
    await act(async () => { await result.current.check(); });
    await act(async () => { await result.current.openReleasePage(); });
    expect(open).not.toHaveBeenCalled();

    requestJson.mockResolvedValueOnce(serverAnswer({ latest: { version: '0.10.3', url: 'javascript:alert(1)' } }));
    await act(async () => { await result.current.check(); });
    await act(async () => { await result.current.openReleasePage(); });
    expect(open).not.toHaveBeenCalled();
  });

  it('has no install, download or cancel', async () => {
    requestJson.mockResolvedValue(serverAnswer());
    const { result } = renderUpdates(session());
    await flush();
    await act(async () => { await result.current.install(); });
    await act(async () => { await result.current.download(); });
    await act(async () => { await result.current.cancel(); });
    expect(requestJson).toHaveBeenCalledTimes(1);
  });

  it('passes the release notes of the server on, as text or as null', async () => {
    requestJson.mockResolvedValueOnce(serverAnswer({ latest: { version: '0.10.2', notes: '## New\n- a thing' } }));
    const { result } = renderUpdates(session());
    await flush();
    expect(result.current.state.latest.notes).toBe('## New\n- a thing');
    expect(mapServerState({ version: '1', latest: { version: '2' } }).latest.notes).toBeNull();
    expect(mapServerState({ version: '1', latest: { version: '2', notes: null } }).latest.notes).toBeNull();
    expect(mapServerState({ version: '1', latest: { version: '2', notes: { html: '<b>' } } }).latest.notes).toBeNull();
  });

  it('keeps the update and its notes next to a failed check', () => {
    const state = mapServerState({ version: '1', latest: { version: '2', notes: 'n' }, error: 'offline', checked_at: null });
    expect(state.phase).toBe('available');
    expect(state.latest.notes).toBe('n');
    expect(state.error).toEqual({ code: 'offline' });
  });

  it('maps no latest and an error to the error phase, and neither to idle', () => {
    expect(mapServerState({ version: '1', latest: null, error: 'unavailable', checked_at: null }).phase).toBe('error');
    expect(mapServerState({ version: '1', latest: null, error: null, checked_at: null }).phase).toBe('idle');
    expect(mapServerState({ version: '1', latest: { version: '2' }, error: 'offline', checked_at: null }).phase).toBe('available');
  });
});

describe('useAppUpdates: disabled', () => {
  it.each([
    ['a network viewer', session({ isOwner: false })],
    ['a plain page (desktop session without the bridge)', { mode: 'desktop', isOwner: true }],
  ])('is off for %s and asks nothing', async (_name, value) => {
    localStorage.setItem(SCHEDULE_STORAGE_KEY, JSON.stringify('start'));
    const { result } = renderUpdates(value);
    await flush();
    expect(result.current.enabled).toBe(false);
    expect(result.current.state).toEqual(DISABLED_STATE);
    expect(requestJson).not.toHaveBeenCalled();
    await act(async () => { await result.current.check(); });
    expect(requestJson).not.toHaveBeenCalled();
    expect(localStorage.getItem(LAST_CHECK_STORAGE_KEY)).toBeNull();
  });
});

describe('useAppUpdates: schedule', () => {
  const setup = async (schedule) => {
    if (schedule) localStorage.setItem(SCHEDULE_STORAGE_KEY, JSON.stringify(schedule));
    const bridge = installUpdatesApi();
    const view = renderUpdates();
    await flush();
    return { ...bridge, ...view };
  };

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] }); });

  it('reads ask when nothing or garbage is stored, and never checks by itself', async () => {
    const first = await setup();
    expect(first.result.current.schedule).toBe('ask');
    cleanup();
    localStorage.setItem(SCHEDULE_STORAGE_KEY, '"sometimes"');
    const second = await setup();
    expect(second.result.current.schedule).toBe('ask');
    await act(async () => { vi.advanceTimersByTime(30 * DAY); });
    expect(first.api.check).not.toHaveBeenCalled();
    expect(second.api.check).not.toHaveBeenCalled();
  });

  it('never checks on never', async () => {
    const { api } = await setup('never');
    await act(async () => { vi.advanceTimersByTime(30 * DAY); });
    expect(api.check).not.toHaveBeenCalled();
  });

  it('checks once at the start on start, and stores the time', async () => {
    const { api } = await setup('start');
    expect(api.check).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(LAST_CHECK_STORAGE_KEY))).toBe(Date.now());
    await act(async () => { vi.advanceTimersByTime(3 * DAY); });
    expect(api.check).toHaveBeenCalledTimes(1);
  });

  it('checks at the start when the last check is a day old on daily, then every hour re-evaluates', async () => {
    localStorage.setItem(LAST_CHECK_STORAGE_KEY, JSON.stringify(Date.now() - DAY));
    const { api } = await setup('daily');
    expect(api.check).toHaveBeenCalledTimes(1);
    // checked just now: the hours that follow are not due
    await act(async () => { vi.advanceTimersByTime(23 * HOUR); });
    expect(api.check).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(HOUR); });
    expect(api.check).toHaveBeenCalledTimes(2);
  });

  it('does not check at the start on daily when the last check is younger than a day', async () => {
    localStorage.setItem(LAST_CHECK_STORAGE_KEY, JSON.stringify(Date.now() - (DAY - 1000)));
    const { api } = await setup('daily');
    expect(api.check).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(HOUR); });
    expect(api.check).toHaveBeenCalledTimes(1);
  });

  it('waits a week on weekly', async () => {
    localStorage.setItem(LAST_CHECK_STORAGE_KEY, JSON.stringify(Date.now() - 6 * DAY));
    const { api } = await setup('weekly');
    expect(api.check).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(DAY - 2 * HOUR); });
    expect(api.check).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(2 * HOUR); });
    expect(api.check).toHaveBeenCalledTimes(1);
  });

  it('checks at the start on weekly when nothing was ever checked', async () => {
    const { api } = await setup('weekly');
    expect(api.check).toHaveBeenCalledTimes(1);
  });

  it('skips the hourly check while an update downloads, and takes it up when that is over', async () => {
    const { api, emit } = await setup('daily');
    expect(api.check).toHaveBeenCalledTimes(1);
    const old = JSON.stringify(Date.now() - 2 * DAY);
    localStorage.setItem(LAST_CHECK_STORAGE_KEY, old);
    emit(makeState({ phase: 'downloading', latest: LATEST }));
    await act(async () => { vi.advanceTimersByTime(HOUR); });
    expect(api.check).toHaveBeenCalledTimes(1);
    emit(makeState({ phase: 'ready', latest: LATEST }));
    await act(async () => { vi.advanceTimersByTime(HOUR); });
    expect(api.check).toHaveBeenCalledTimes(2);
  });

  it('stores the time of Check now whatever the schedule, and setSchedule saves and validates', async () => {
    const { api, result } = await setup('never');
    await act(async () => { await result.current.check(); });
    expect(api.check).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(LAST_CHECK_STORAGE_KEY))).toBe(Date.now());

    act(() => result.current.setSchedule('daily'));
    expect(result.current.schedule).toBe('daily');
    expect(JSON.parse(localStorage.getItem(SCHEDULE_STORAGE_KEY))).toBe('daily');
    act(() => result.current.setSchedule('bogus'));
    expect(result.current.schedule).toBe('daily');
  });

  it('setting weekly and then checking right away does not check twice', async () => {
    const { api, result } = await setup();
    await act(async () => {
      result.current.setSchedule('weekly');
      await result.current.check();
    });
    expect(api.check).toHaveBeenCalledTimes(1);
  });

  it('stops the hourly timer on unmount', async () => {
    localStorage.setItem(LAST_CHECK_STORAGE_KEY, JSON.stringify(Date.now()));
    const { api, unmount } = await setup('daily');
    unmount();
    await act(async () => { vi.advanceTimersByTime(3 * DAY); });
    expect(api.check).not.toHaveBeenCalled();
  });
});

describe('hasUpdateAvailable', () => {
  it.each([
    ['available', makeState({ phase: 'available', latest: LATEST }), true],
    ['downloading', makeState({ phase: 'downloading', latest: LATEST }), true],
    ['ready', makeState({ phase: 'ready', latest: LATEST }), true],
    ['an error with a known release', makeState({ phase: 'error', latest: LATEST, error: { code: 'unverified' } }), true],
    ['an error without a release', makeState({ phase: 'error', error: { code: 'offline' } }), false],
    ['idle', makeState(), false],
    ['checking', makeState({ phase: 'checking' }), false],
    ['a re-check of a known update', makeState({ phase: 'checking', latest: LATEST }), true],
    ['available with a failed download', makeState({ phase: 'available', latest: LATEST, error: { code: 'download_failed' } }), true],
  ])('%s', (_name, state, expected) => {
    expect(hasUpdateAvailable(state)).toBe(expected);
  });
});
