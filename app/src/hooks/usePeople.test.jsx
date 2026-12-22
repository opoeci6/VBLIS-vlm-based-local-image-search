import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { POLL_INTERVAL_MS } from './useAnimeCharacters';
import { isPeopleStatusLive, usePeople } from './usePeople';
import { installPeopleBackend, makePeopleStatus, PEOPLE_OFF, respond } from '../test/peopleFixtures';

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

const RUNNING = (done, total = 1000) => makePeopleStatus({ scan: { state: 'running', done, total, pending: total - done } });

describe('isPeopleStatusLive', () => {
  it('is true while a download runs or the search for faces is queued, running or paused', () => {
    expect(isPeopleStatusLive(makePeopleStatus({ assets: { state: 'downloading' } }))).toBe(true);
    for (const state of ['queued', 'running', 'paused']) expect(isPeopleStatusLive(makePeopleStatus({ scan: { state } }))).toBe(true);
  });

  it('is false when nothing runs, and for no status', () => {
    expect(isPeopleStatusLive(makePeopleStatus())).toBe(false);
    expect(isPeopleStatusLive(PEOPLE_OFF())).toBe(false);
    expect(isPeopleStatusLive(null)).toBe(false);
  });
});

describe('usePeople', () => {
  let backend;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('reading and polling', () => {
    it('reads the status once and does not poll while nothing runs', async () => {
      backend = installPeopleBackend(makePeopleStatus());
      const { result } = renderHook(() => usePeople());
      expect(result.current.status).toBeNull();
      await flush();
      expect(result.current.status).toEqual(makePeopleStatus());
      await advance(POLL_INTERVAL_MS * 10);
      expect(backend.gets()).toHaveLength(1);
    });

    it('reads nothing while it is not active', async () => {
      backend = installPeopleBackend(makePeopleStatus());
      renderHook(() => usePeople({ active: false }));
      await advance(POLL_INTERVAL_MS * 3);
      expect(backend.calls).toHaveLength(0);
    });

    it('says the first read failed, and recovers on reload', async () => {
      backend = installPeopleBackend(makePeopleStatus());
      backend.handlers['GET /people/status'] = () => respond({ detail: 'boom' }, 500);
      const { result } = renderHook(() => usePeople());
      await flush();
      expect(result.current.loadFailed).toBe(true);
      expect(result.current.status).toBeNull();
      delete backend.handlers['GET /people/status'];
      await act(async () => { await result.current.reload(); });
      expect(result.current.loadFailed).toBe(false);
      expect(result.current.status.enabled).toBe(true);
    });

    it('keeps the last status when a later read fails', async () => {
      backend = installPeopleBackend(RUNNING(10));
      const { result } = renderHook(() => usePeople());
      await flush();
      backend.handlers['GET /people/status'] = () => { throw new Error('offline'); };
      await advance(POLL_INTERVAL_MS);
      expect(result.current.status.scan.done).toBe(10);
      expect(result.current.loadFailed).toBe(true);
    });

    it.each([
      ['a download', makePeopleStatus({ assets: { state: 'downloading', total_bytes: 100, current_bytes: 1 } })],
      ['a scan that waits', makePeopleStatus({ scan: { state: 'queued' } })],
      ['a scan that runs', RUNNING(1)],
      ['a scan that is paused', makePeopleStatus({ scan: { state: 'paused' } })],
    ])('polls while there is %s, and stops when it is over', async (_name, status) => {
      backend = installPeopleBackend(status);
      renderHook(() => usePeople());
      await flush();
      await advance(POLL_INTERVAL_MS * 3);
      expect(backend.gets()).toHaveLength(4);
      backend.status = makePeopleStatus();
      await advance(POLL_INTERVAL_MS);
      expect(backend.gets()).toHaveLength(5);
      await advance(POLL_INTERVAL_MS * 5);
      expect(backend.gets()).toHaveLength(5);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('stops at unmount', async () => {
      backend = installPeopleBackend(RUNNING(10));
      const { unmount } = renderHook(() => usePeople());
      await flush();
      unmount();
      await advance(POLL_INTERVAL_MS * 5);
      expect(backend.gets()).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('works out the time left of a steady scan, and forgets it when the scan stops', async () => {
      backend = installPeopleBackend(RUNNING(0));
      const { result } = renderHook(() => usePeople());
      await flush();
      for (const done of [100, 200, 300]) {
        backend.status = RUNNING(done);
        await advance(POLL_INTERVAL_MS);
      }
      expect(result.current.secondsLeft).toBe(10);
      backend.status = makePeopleStatus({ scan: { state: 'paused', done: 300, total: 1000 } });
      await advance(POLL_INTERVAL_MS);
      expect(result.current.secondsLeft).toBeNull();
    });
  });

  describe('changes', () => {
    it('sends each action to its route and uses the status it answers with', async () => {
      backend = installPeopleBackend(PEOPLE_OFF());
      const { result } = renderHook(() => usePeople());
      await flush();
      let outcome;
      await act(async () => { outcome = await result.current.setEnabled(true); });
      expect(outcome).toEqual({ ok: true });
      expect(backend.of('POST', '/people/enabled')[0].body).toEqual({ enabled: true });
      expect(result.current.status.assets.state).toBe('downloading');
      expect(backend.gets()).toHaveLength(1);
      // The new status is a live one: polling starts.
      await advance(POLL_INTERVAL_MS);
      expect(backend.gets()).toHaveLength(2);

      await act(async () => {
        await result.current.cancelDownload();
        await result.current.download();
        await result.current.scan(true);
        await result.current.scan();
        await result.current.deleteAll();
      });
      expect(backend.of('POST', '/people/download/cancel')).toHaveLength(1);
      expect(backend.of('POST', '/people/download')).toHaveLength(1);
      expect(backend.of('POST', '/people/scan').map((call) => call.body)).toEqual([{ retry_failed: true }, { retry_failed: false }]);
      expect(backend.of('POST', '/people/delete-all')[0].body).toEqual({ confirm: true });
      expect(result.current.status).toEqual(PEOPLE_OFF());
    });

    it('answers a refusal with its code and a sentence, and keeps the old status', async () => {
      backend = installPeopleBackend(makePeopleStatus({ people: 3 }));
      backend.handlers['POST /people/delete-all'] = () => respond({ detail: 'Busy', code: 'busy' }, 409);
      const { result } = renderHook(() => usePeople());
      await flush();
      const before = result.current.status;
      let outcome;
      await act(async () => { outcome = await result.current.deleteAll(); });
      expect(outcome).toEqual({ ok: false, code: 'busy', message: 'Busy' });
      expect(result.current.status).toBe(before);
      expect(result.current.isBusy).toBe(false);
    });

    it('reads the status again after a refusal, which may have turned the feature off', async () => {
      backend = installPeopleBackend(makePeopleStatus({ people: 3 }));
      backend.handlers['POST /people/delete-all'] = () => {
        backend.status = makePeopleStatus({ enabled: false, ready: false, stored: true });
        return respond({ detail: 'A file is in use.', code: 'busy' }, 409);
      };
      const { result } = renderHook(() => usePeople());
      await flush();
      let outcome;
      await act(async () => { outcome = await result.current.deleteAll(); });
      expect(outcome.ok).toBe(false);
      expect(result.current.status.enabled).toBe(false);
      expect(result.current.status.stored).toBe(true);
    });

    it('is busy while a change is being sent', async () => {
      backend = installPeopleBackend(makePeopleStatus());
      let release;
      backend.handlers['POST /people/scan'] = () => new Promise((resolve) => { release = () => resolve(respond(makePeopleStatus())); });
      const { result } = renderHook(() => usePeople());
      await flush();
      let pending;
      act(() => { pending = result.current.scan(); });
      expect(result.current.isBusy).toBe(true);
      await act(async () => { release(); await pending; });
      expect(result.current.isBusy).toBe(false);
    });

    it('does not let a slow old read bring back an old state', async () => {
      backend = installPeopleBackend(RUNNING(10));
      const { result } = renderHook(() => usePeople());
      await flush();
      let releasePoll;
      backend.handlers['GET /people/status'] = () => new Promise((resolve) => { releasePoll = () => resolve(respond(RUNNING(10))); });
      backend.handlers['POST /people/scan'] = () => respond(makePeopleStatus({ people: 7 }));
      await advance(POLL_INTERVAL_MS);
      await act(async () => { await result.current.scan(); });
      expect(result.current.status.people).toBe(7);
      await act(async () => { releasePoll(); });
      expect(result.current.status.people).toBe(7);
    });
  });
});
