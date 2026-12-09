import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { deferred, failure, installCharactersBackend, respond } from '../test/charactersFixtures';
import { useLatestJson } from './useLatestJson';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// Requests that wait until the test answers them, in the order they were made
const heldRequests = (backend) => {
  const held = [];
  backend.on('GET /characters/list', () => {
    const request = deferred();
    held.push(request);
    return request.promise;
  });
  return held;
};

describe('useLatestJson', () => {
  it('loads when enabled and tells the caller about every answer it uses', async () => {
    const backend = installCharactersBackend();
    backend.on('GET /characters/list', () => respond({ value: 1 }));
    const onData = vi.fn();
    const { result } = renderHook(() => useLatestJson('/characters/list', true, onData));
    expect(result.current.status).toBe('loading');
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(result.current.data).toEqual({ value: 1 });
    expect(onData).toHaveBeenCalledWith({ value: 1 });
  });

  it('asks for nothing while it is not enabled, and loads when it turns on', async () => {
    const backend = installCharactersBackend();
    backend.on('GET /characters/list', () => respond({ value: 1 }));
    const { result, rerender } = renderHook(({ on }) => useLatestJson('/characters/list', on), { initialProps: { on: false } });
    await act(async () => { await result.current.reload(); });
    expect(backend.fetch).not.toHaveBeenCalled();
    rerender({ on: true });
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(backend.fetch).toHaveBeenCalledTimes(1);
  });

  it('uses only the newest answer: an older one that arrives later is dropped', async () => {
    const backend = installCharactersBackend();
    const held = heldRequests(backend);
    const onData = vi.fn();
    const { result } = renderHook(() => useLatestJson('/characters/list', true, onData));
    await waitFor(() => expect(held).toHaveLength(1));
    act(() => { result.current.reload(); });
    await waitFor(() => expect(held).toHaveLength(2));

    await act(async () => held[1].resolve(respond({ value: 'new' })));
    expect(result.current.data).toEqual({ value: 'new' });
    await act(async () => held[0].resolve(respond({ value: 'old' })));
    expect(result.current.data).toEqual({ value: 'new' });
    expect(onData).toHaveBeenCalledTimes(1);
  });

  it('keeps the old data while a reload runs and when it fails', async () => {
    const backend = installCharactersBackend();
    backend.on('GET /characters/list', () => respond({ value: 1 }));
    const { result } = renderHook(() => useLatestJson('/characters/list', true));
    await waitFor(() => expect(result.current.status).toBe('ready'));

    const second = deferred();
    backend.on('GET /characters/list', () => second.promise);
    act(() => { result.current.reload(); });
    expect(result.current.status).toBe('loading');
    expect(result.current.data).toEqual({ value: 1 });
    await act(async () => second.resolve(failure(500, null)));
    expect(result.current.status).toBe('failed');
    expect(result.current.data).toEqual({ value: 1 });
    expect(result.current.message).toBeTruthy();
  });

  it('drops an answer that comes after it was switched off or unmounted, and ignores a reload then', async () => {
    const backend = installCharactersBackend();
    const held = heldRequests(backend);
    const onData = vi.fn();
    const { result, rerender, unmount } = renderHook(({ on }) => useLatestJson('/characters/list', on, onData), { initialProps: { on: true } });
    await waitFor(() => expect(held).toHaveLength(1));
    rerender({ on: false });
    await act(async () => held[0].resolve(respond({ value: 1 })));
    expect(onData).not.toHaveBeenCalled();
    expect(result.current.data).toBeNull();

    await act(async () => { await result.current.reload(); });
    expect(held).toHaveLength(1);

    rerender({ on: true });
    await waitFor(() => expect(held).toHaveLength(2));
    unmount();
    await act(async () => held[1].resolve(respond({ value: 2 })));
    expect(onData).not.toHaveBeenCalled();
  });
});
