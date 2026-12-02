import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useModelDownloadSource } from './useModelDownloadSource';

const HF = { source: 'huggingface', url: null, endpoint: 'https://huggingface.co' };
const MIRROR = { source: 'hf-mirror', url: null, endpoint: 'https://hf-mirror.com' };
const CUSTOM = { source: 'custom', url: 'https://models.example.org/hf', endpoint: 'https://models.example.org/hf' };

const reply = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

describe('useModelDownloadSource', () => {
  let routes;
  let fetchMock;

  const calls = (route) => fetchMock.mock.calls
    .filter(([url, init]) => `${init?.method || 'GET'} ${new URL(String(url)).pathname}` === route)
    .map(([, init]) => ({ init, body: init?.body ? JSON.parse(init.body) : undefined }));

  beforeEach(() => {
    routes = { 'GET /settings/download-source': () => reply(HF) };
    fetchMock = vi.fn(async (url, init) => {
      const key = `${init?.method || 'GET'} ${new URL(String(url)).pathname}`;
      if (!routes[key]) throw new Error(`unexpected request: ${key}`);
      return routes[key](init);
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('reads the source once when mounted, and never again by itself', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { result } = renderHook(() => useModelDownloadSource());
      expect(result.current.source).toBeNull();
      await waitFor(() => expect(result.current.source).toEqual(HF));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(calls('GET /settings/download-source')).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays empty when the read fails', async () => {
    routes['GET /settings/download-source'] = () => reply({ detail: 'nope' }, 500);
    const { result } = renderHook(() => useModelDownloadSource());
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    expect(result.current.source).toBeNull();
    expect(result.current.error).toBeNull();
  });

  it.each([
    ['huggingface', { source: 'huggingface', url: 'https://ignored.example' }, { source: 'huggingface', url: null }, HF],
    ['hf-mirror', { source: 'hf-mirror', url: '' }, { source: 'hf-mirror', url: null }, MIRROR],
    ['custom', { source: 'custom', url: 'https://models.example.org/hf' }, { source: 'custom', url: 'https://models.example.org/hf' }, CUSTOM],
  ])('saves %s with the right body and takes the answer', async (_kind, input, body, answer) => {
    routes['POST /settings/download-source'] = () => reply(answer);
    const { result } = renderHook(() => useModelDownloadSource());
    await waitFor(() => expect(result.current.source).toEqual(HF));

    let ok;
    await act(async () => { ok = await result.current.save(input); });

    expect(ok).toBe(true);
    const [post] = calls('POST /settings/download-source');
    expect(post.body).toEqual(body);
    expect(post.init.headers).toMatchObject({ 'Content-Type': 'application/json' });
    expect(result.current.source).toEqual(answer);
    expect(result.current.saved).toBe(true);
    expect(result.current.error).toBeNull();
    expect(result.current.isSaving).toBe(false);
  });

  it('is saving while the request is open', async () => {
    let finish;
    routes['POST /settings/download-source'] = () => new Promise((resolve) => { finish = () => resolve(reply(MIRROR)); });
    const { result } = renderHook(() => useModelDownloadSource());
    await waitFor(() => expect(result.current.source).toEqual(HF));

    let pending;
    act(() => { pending = result.current.save({ source: 'hf-mirror' }); });
    expect(result.current.isSaving).toBe(true);
    await act(async () => { finish(); await pending; });
    expect(result.current.isSaving).toBe(false);
  });

  it('shows a translated sentence for a refused address and keeps the source', async () => {
    routes['POST /settings/download-source'] = () => reply(
      { detail: 'The download address must be an https address.', code: 'invalid_source' },
      400,
    );
    const { result } = renderHook(() => useModelDownloadSource());
    await waitFor(() => expect(result.current.source).toEqual(HF));

    let ok;
    await act(async () => { ok = await result.current.save({ source: 'custom', url: 'http://x.example' }); });

    expect(ok).toBe(false);
    // the code is translated (the server's English detail is not shown)
    expect(result.current.error).toBe('This address can\'t be used. Enter an https:// address without a user name, password, "?" or "#".');
    expect(result.current.saved).toBe(false);
    expect(result.current.source).toEqual(HF);
    expect(result.current.isSaving).toBe(false);
  });

  it('says so when the server cannot be reached', async () => {
    routes['POST /settings/download-source'] = () => { throw new TypeError('Failed to fetch'); };
    const { result } = renderHook(() => useModelDownloadSource());
    await waitFor(() => expect(result.current.source).toEqual(HF));

    await act(async () => { await result.current.save({ source: 'hf-mirror' }); });

    expect(result.current.error).toBeTruthy();
    expect(result.current.saved).toBe(false);
  });

  it('forgets the last outcome on a new save and on resetOutcome', async () => {
    routes['POST /settings/download-source'] = () => reply(MIRROR);
    const { result } = renderHook(() => useModelDownloadSource());
    await waitFor(() => expect(result.current.source).toEqual(HF));

    await act(async () => { await result.current.save({ source: 'hf-mirror' }); });
    expect(result.current.saved).toBe(true);
    act(() => { result.current.resetOutcome(); });
    expect(result.current.saved).toBe(false);

    // a code without a translation shows the server's own text
    routes['POST /settings/download-source'] = () => reply({ detail: 'bad', code: 'no_such_code' }, 400);
    await act(async () => { await result.current.save({ source: 'custom', url: 'x' }); });
    expect(result.current.error).toBe('bad');
    routes['POST /settings/download-source'] = () => reply(CUSTOM);
    await act(async () => { await result.current.save({ source: 'custom', url: CUSTOM.url }); });
    expect(result.current.error).toBeNull();
    expect(result.current.saved).toBe(true);
  });
});
