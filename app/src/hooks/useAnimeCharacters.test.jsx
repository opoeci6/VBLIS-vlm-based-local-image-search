import { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { estimateSecondsLeft, isStatusLive, POLL_INTERVAL_MS, useAnimeCharacters } from './useAnimeCharacters';
import { installBackend, makeStatus, OFF, respond } from '../test/animeCharactersFixtures';

const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

const RUNNING = (done, total = 1000) => makeStatus({ tagging: { state: 'running', done, total, pending: total - done } });

describe('estimateSecondsLeft', () => {
  const samples = (...pairs) => pairs.map(([at, done]) => ({ at, done }));

  it('is null until there are enough readings over enough time', () => {
    expect(estimateSecondsLeft(samples([0, 0], [1500, 100], [3000, 200]), 1000)).toBeNull();
    expect(estimateSecondsLeft(samples([0, 0], [500, 10], [1000, 20], [1500, 30]), 1000)).toBeNull();
  });

  it('is null without progress, without a total, or when the work is done', () => {
    expect(estimateSecondsLeft(samples([0, 5], [2000, 5], [4000, 5], [6000, 5]), 1000)).toBeNull();
    expect(estimateSecondsLeft(samples([0, 0], [2000, 10], [4000, 20], [6000, 30]), 0)).toBeNull();
    expect(estimateSecondsLeft(samples([0, 0], [2000, 500], [4000, 900], [6000, 1000]), 1000)).toBeNull();
  });

  it('rounds to 5 s below a minute and to 10 s above', () => {
    // 100 per 1.5 s: 700 left take 10.5 s -> 10
    expect(estimateSecondsLeft(samples([0, 0], [1500, 100], [3000, 200], [4500, 300]), 1000)).toBe(10);
    // 10 per 1.5 s: 970 left take 145.5 s -> 150
    expect(estimateSecondsLeft(samples([0, 0], [1500, 10], [3000, 20], [4500, 30]), 1000)).toBe(150);
    // almost done: never below one step
    expect(estimateSecondsLeft(samples([0, 0], [1500, 300], [3000, 600], [4500, 999]), 1000)).toBe(5);
  });
});

describe('isStatusLive', () => {
  it('is true while a download runs or the tagging is queued, running or paused', () => {
    expect(isStatusLive(makeStatus({ assets: { state: 'downloading' } }))).toBe(true);
    for (const state of ['queued', 'running', 'paused']) expect(isStatusLive(makeStatus({ tagging: { state } }))).toBe(true);
  });

  it('is false when nothing runs, and for no status', () => {
    expect(isStatusLive(makeStatus())).toBe(false);
    expect(isStatusLive(OFF())).toBe(false);
    expect(isStatusLive(null)).toBe(false);
  });
});

describe('useAnimeCharacters', () => {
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

  describe('reading', () => {
    it('reads the status once and does not poll while nothing runs', async () => {
      backend = installBackend(makeStatus());
      const { result } = renderHook(() => useAnimeCharacters());
      expect(result.current.status).toBeNull();
      await flush();
      expect(result.current.status).toEqual(makeStatus());
      await advance(POLL_INTERVAL_MS * 10);
      expect(backend.gets()).toHaveLength(1);
    });

    it('reads nothing while it is not active, and reads when it becomes active', async () => {
      backend = installBackend(makeStatus());
      const { result, rerender } = renderHook(({ active }) => useAnimeCharacters({ active }), { initialProps: { active: false } });
      await advance(POLL_INTERVAL_MS * 3);
      expect(backend.calls).toHaveLength(0);
      expect(result.current.status).toBeNull();
      rerender({ active: true });
      await flush();
      expect(backend.gets()).toHaveLength(1);
      expect(result.current.status).not.toBeNull();
    });

    it('says the first read failed, and recovers on reload', async () => {
      backend = installBackend(makeStatus());
      backend.handlers['GET /characters/status'] = () => respond({ detail: 'boom' }, 500);
      const { result } = renderHook(() => useAnimeCharacters());
      await flush();
      expect(result.current.loadFailed).toBe(true);
      expect(result.current.status).toBeNull();
      delete backend.handlers['GET /characters/status'];
      await act(async () => { await result.current.reload(); });
      expect(result.current.loadFailed).toBe(false);
      expect(result.current.status.enabled).toBe(true);
    });

    it('keeps the last status when a later read fails', async () => {
      backend = installBackend(RUNNING(10));
      const { result } = renderHook(() => useAnimeCharacters());
      await flush();
      backend.handlers['GET /characters/status'] = () => { throw new Error('offline'); };
      await advance(POLL_INTERVAL_MS);
      expect(result.current.status.tagging.done).toBe(10);
      expect(result.current.loadFailed).toBe(true);
      delete backend.handlers['GET /characters/status'];
      backend.status = RUNNING(20);
      await advance(POLL_INTERVAL_MS);
      expect(result.current.status.tagging.done).toBe(20);
      expect(result.current.loadFailed).toBe(false);
    });
  });

  describe('polling', () => {
    it('polls every 1.5 s while tagging runs and stops when it is over', async () => {
      backend = installBackend(RUNNING(10));
      const { result } = renderHook(() => useAnimeCharacters());
      await flush();
      expect(backend.gets()).toHaveLength(1);
      await advance(POLL_INTERVAL_MS - 1);
      expect(backend.gets()).toHaveLength(1);
      await advance(1);
      expect(backend.gets()).toHaveLength(2);
      backend.status = RUNNING(500);
      await advance(POLL_INTERVAL_MS);
      expect(backend.gets()).toHaveLength(3);
      expect(result.current.status.tagging.done).toBe(500);

      backend.status = makeStatus({ characters: 12, tagged_files: 300 });
      await advance(POLL_INTERVAL_MS);
      expect(backend.gets()).toHaveLength(4);
      expect(result.current.status.characters).toBe(12);
      await advance(POLL_INTERVAL_MS * 10);
      expect(backend.gets()).toHaveLength(4);
    });

    it.each([
      ['a download', makeStatus({ assets: { state: 'downloading', total_bytes: 100, current_bytes: 1 } })],
      ['tagging that waits', makeStatus({ tagging: { state: 'queued' } })],
      ['tagging that is paused', makeStatus({ tagging: { state: 'paused' } })],
    ])('polls while %s', async (_name, status) => {
      backend = installBackend(status);
      renderHook(() => useAnimeCharacters());
      await flush();
      await advance(POLL_INTERVAL_MS * 3);
      expect(backend.gets()).toHaveLength(4);
    });

    it('never has two reads in flight', async () => {
      backend = installBackend(RUNNING(10));
      const releases = [];
      let inFlight = 0;
      let peak = 0;
      let reads = 0;
      backend.handlers['GET /characters/status'] = async () => {
        reads += 1;
        if (reads === 1) return respond(RUNNING(10));
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => { releases.push(resolve); });
        inFlight -= 1;
        return respond(RUNNING(10));
      };
      renderHook(() => useAnimeCharacters());
      await flush();
      // The second read is slow: no third one starts meanwhile.
      await advance(POLL_INTERVAL_MS * 5);
      expect(reads).toBe(2);
      releases[0]();
      await flush();
      await advance(POLL_INTERVAL_MS);
      expect(reads).toBe(3);
      expect(peak).toBe(1);
    });

    it('stops at unmount, and an answer that arrives later is ignored', async () => {
      backend = installBackend(RUNNING(10));
      const { result, unmount } = renderHook(() => useAnimeCharacters());
      await flush();
      let release;
      backend.handlers['GET /characters/status'] = () => new Promise((resolve) => { release = () => resolve(respond(RUNNING(900))); });
      await advance(POLL_INTERVAL_MS);
      const calls = backend.gets().length;
      unmount();
      release();
      await advance(POLL_INTERVAL_MS * 5);
      expect(backend.gets()).toHaveLength(calls);
      expect(result.current.status.tagging.done).toBe(10);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('stops when it is no longer active', async () => {
      backend = installBackend(RUNNING(10));
      const { rerender } = renderHook(({ active }) => useAnimeCharacters({ active }), { initialProps: { active: true } });
      await flush();
      await advance(POLL_INTERVAL_MS);
      expect(backend.gets()).toHaveLength(2);
      rerender({ active: false });
      await advance(POLL_INTERVAL_MS * 5);
      expect(backend.gets()).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('does not read while the page is hidden, and goes on when it is shown', async () => {
      backend = installBackend(RUNNING(10));
      renderHook(() => useAnimeCharacters());
      await flush();
      const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
      await advance(POLL_INTERVAL_MS * 3);
      expect(backend.gets()).toHaveLength(1);
      visibility.mockReturnValue('visible');
      await advance(POLL_INTERVAL_MS);
      expect(backend.gets()).toHaveLength(2);
    });

    it('keeps the identity of the status, and commits nothing, while a poll brings the same values', async () => {
      backend = installBackend(RUNNING(10));
      let commits = 0;
      const wrapper = ({ children }) => <Profiler id="hook" onRender={() => { commits += 1; }}>{children}</Profiler>;
      const { result } = renderHook(() => useAnimeCharacters(), { wrapper });
      await flush();
      const first = result.current.status;
      // React may render once more after the first update that changes nothing; the polls after it commit nothing.
      await advance(POLL_INTERVAL_MS);
      const commitsAfterFirstPoll = commits;
      await advance(POLL_INTERVAL_MS * 3);
      expect(backend.gets()).toHaveLength(5);
      expect(result.current.status).toBe(first);
      expect(commits).toBe(commitsAfterFirstPoll);
    });
  });

  describe('time left', () => {
    it('is unknown at first, then follows the pace of the readings', async () => {
      backend = installBackend(RUNNING(0));
      const { result } = renderHook(() => useAnimeCharacters());
      await flush();
      expect(result.current.secondsLeft).toBeNull();
      // 100 more every 1.5 s
      for (const done of [100, 200]) {
        backend.status = RUNNING(done);
        await advance(POLL_INTERVAL_MS);
        expect(result.current.secondsLeft).toBeNull();
      }
      backend.status = RUNNING(300);
      await advance(POLL_INTERVAL_MS);
      expect(result.current.secondsLeft).toBe(10);
      backend.status = RUNNING(700);
      await advance(POLL_INTERVAL_MS);
      expect(result.current.secondsLeft).toBeGreaterThan(0);
      expect(result.current.secondsLeft).toBeLessThan(10);
    });

    it('goes away when the tagging stops, and starts over with a new run', async () => {
      backend = installBackend(RUNNING(0));
      const { result } = renderHook(() => useAnimeCharacters());
      await flush();
      for (const done of [100, 200, 300]) {
        backend.status = RUNNING(done);
        await advance(POLL_INTERVAL_MS);
      }
      expect(result.current.secondsLeft).toBe(10);
      backend.status = makeStatus({ tagging: { state: 'paused', done: 300, total: 1000 } });
      await advance(POLL_INTERVAL_MS);
      expect(result.current.secondsLeft).toBeNull();
      backend.status = RUNNING(400);
      await advance(POLL_INTERVAL_MS);
      expect(result.current.secondsLeft).toBeNull();
    });

    it('starts over when the total changes', async () => {
      backend = installBackend(RUNNING(0));
      const { result } = renderHook(() => useAnimeCharacters());
      await flush();
      for (const done of [100, 200, 300]) {
        backend.status = RUNNING(done);
        await advance(POLL_INTERVAL_MS);
      }
      expect(result.current.secondsLeft).toBe(10);
      backend.status = RUNNING(5, 2000);
      await advance(POLL_INTERVAL_MS);
      expect(result.current.secondsLeft).toBeNull();
    });
  });

  describe('changes', () => {
    it('uses the status a POST answers with, without another read', async () => {
      backend = installBackend(OFF());
      backend.handlers['POST /characters/enabled'] = () => respond(makeStatus({ assets: { state: 'downloading', total_bytes: 100 } }));
      const { result } = renderHook(() => useAnimeCharacters());
      await flush();
      let outcome;
      await act(async () => { outcome = await result.current.setEnabled(true); });
      expect(outcome).toEqual({ ok: true });
      expect(backend.of('POST', '/characters/enabled')[0].body).toEqual({ enabled: true });
      expect(result.current.status.assets.state).toBe('downloading');
      expect(backend.gets()).toHaveLength(1);
      // The new status is a live one: polling starts.
      await advance(POLL_INTERVAL_MS);
      expect(backend.gets()).toHaveLength(2);
    });

    it('sends each command to its route', async () => {
      backend = installBackend(makeStatus());
      for (const key of ['POST /characters/download', 'POST /characters/download/cancel', 'POST /characters/remove', 'POST /characters/tag']) {
        backend.handlers[key] = () => respond(makeStatus());
      }
      const { result } = renderHook(() => useAnimeCharacters());
      await flush();
      await act(async () => {
        await result.current.download();
        await result.current.cancelDownload();
        await result.current.removeFiles();
        await result.current.tag(true);
        await result.current.tag(false);
      });
      expect(backend.of('POST', '/characters/download')).toHaveLength(1);
      expect(backend.of('POST', '/characters/download/cancel')).toHaveLength(1);
      expect(backend.of('POST', '/characters/remove')).toHaveLength(1);
      expect(backend.of('POST', '/characters/tag').map((call) => call.body)).toEqual([{ retry_failed: true }, { retry_failed: false }]);
    });

    it('reads the status again after a change that answers only ok', async () => {
      backend = installBackend(makeStatus());
      backend.handlers['PATCH /characters/own/s%3Aabc'] = () => respond({ ok: true });
      backend.handlers['POST /characters/own/s%3Aabc/delete'] = () => respond({ ok: true });
      backend.handlers['POST /characters/d%3A1/names'] = () => respond({ ok: true });
      const { result } = renderHook(() => useAnimeCharacters());
      await flush();
      await act(async () => {
        await result.current.updateOwn('s:abc', { name: 'Mina' });
        await result.current.deleteOwn('s:abc');
        await result.current.setNames('d:1', ['Mi']);
      });
      expect(backend.of('PATCH', '/characters/own/s%3Aabc')[0].body).toEqual({ name: 'Mina' });
      expect(backend.of('POST', '/characters/d%3A1/names')[0].body).toEqual({ names: ['Mi'] });
      expect(backend.gets()).toHaveLength(4);
    });

    it('answers a refusal with its code and a sentence, and changes nothing', async () => {
      backend = installBackend(makeStatus());
      backend.handlers['PATCH /characters/own/s%3Aabc'] = () => respond({ detail: 'That name is taken', code: 'duplicate_name' }, 409);
      const { result } = renderHook(() => useAnimeCharacters());
      await flush();
      let outcome;
      await act(async () => { outcome = await result.current.updateOwn('s:abc', { name: 'x' }); });
      expect(outcome).toMatchObject({ ok: false, code: 'duplicate_name' });
      expect(typeof outcome.message).toBe('string');
      expect(backend.gets()).toHaveLength(1);
      expect(result.current.isBusy).toBe(false);
    });

    it('is busy while a change is being sent', async () => {
      backend = installBackend(makeStatus());
      let release;
      backend.handlers['POST /characters/tag'] = () => new Promise((resolve) => { release = () => resolve(respond(makeStatus())); });
      const { result } = renderHook(() => useAnimeCharacters());
      await flush();
      let pending;
      act(() => { pending = result.current.tag(false); });
      expect(result.current.isBusy).toBe(true);
      await act(async () => { release(); await pending; });
      expect(result.current.isBusy).toBe(false);
    });

    it('does not let a slow old read bring back an old state', async () => {
      backend = installBackend(RUNNING(10));
      const { result } = renderHook(() => useAnimeCharacters());
      await flush();
      let releasePoll;
      backend.handlers['GET /characters/status'] = () => new Promise((resolve) => { releasePoll = () => resolve(respond(RUNNING(10))); });
      backend.handlers['POST /characters/tag'] = () => respond(makeStatus({ characters: 7 }));
      await advance(POLL_INTERVAL_MS);
      // The read started first and answers last: its (older) answer is dropped.
      await act(async () => { await result.current.tag(false); });
      expect(result.current.status.characters).toBe(7);
      await act(async () => { releasePoll(); });
      expect(result.current.status.characters).toBe(7);
      expect(result.current.status.tagging.state).toBe('idle');
    });
  });
});
