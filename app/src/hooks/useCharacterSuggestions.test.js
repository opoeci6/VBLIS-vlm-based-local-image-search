import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { fetchCharacterSuggestions, useCharacterSuggestions } from './useCharacterSuggestions';

const MIDORI = { id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false, series: [], count: 3, exact: true };
const answer = (suggestions) => ({ ok: true, json: async () => ({ suggestions }) });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn(async () => answer([MIDORI])));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = (ms = 200) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe('fetchCharacterSuggestions', () => {
  it('asks for the text, and for characters without pictures when told to', async () => {
    expect(await fetchCharacterSuggestions('小绿 a&b')).toEqual([MIDORI]);
    const [first] = fetch.mock.calls[0];
    expect(new URL(first, 'http://x').searchParams.get('q')).toBe('小绿 a&b');
    expect(new URL(first, 'http://x').searchParams.get('all')).toBe(null);
    await fetchCharacterSuggestions('m', { all: true, limit: 5 });
    const params = new URL(fetch.mock.calls[1][0], 'http://x').searchParams;
    expect([params.get('all'), params.get('limit')]).toEqual(['1', '5']);
  });

  it('throws when the backend refuses, and copes with an odd answer', async () => {
    fetch.mockResolvedValueOnce({ ok: false, status: 409 });
    await expect(fetchCharacterSuggestions('m')).rejects.toThrow('HTTP 409');
    fetch.mockResolvedValueOnce({ ok: true, json: async () => null });
    expect(await fetchCharacterSuggestions('m')).toEqual([]);
  });
});

describe('useCharacterSuggestions', () => {
  it('asks once, after a pause in typing', async () => {
    const { result, rerender } = renderHook(({ q }) => useCharacterSuggestions(q), { initialProps: { q: 'm' } });
    rerender({ q: 'mi' });
    rerender({ q: ' mid ' });
    expect(fetch).not.toHaveBeenCalled();
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.current).toEqual({ suggestions: [MIDORI], forQuery: 'mid', loading: false });
  });

  it('keeps the old list while the next one loads, and drops a late answer', async () => {
    const { result, rerender } = renderHook(({ q }) => useCharacterSuggestions(q), { initialProps: { q: 'mid' } });
    await settle();
    let resolveLate;
    fetch.mockImplementationOnce(() => new Promise((resolve) => { resolveLate = resolve; }));
    rerender({ q: 'mido' });
    await settle();
    expect(result.current).toMatchObject({ suggestions: [MIDORI], forQuery: 'mid', loading: true });
    fetch.mockResolvedValueOnce(answer([]));
    rerender({ q: 'midox' });
    await settle();
    resolveLate(answer([MIDORI]));
    await settle();
    expect(result.current).toEqual({ suggestions: [], forQuery: 'midox', loading: false });
  });

  it('asks nothing while off or empty, and forgets the list', async () => {
    const { result, rerender } = renderHook(({ q, enabled }) => useCharacterSuggestions(q, { enabled }),
      { initialProps: { q: 'mid', enabled: true } });
    await settle();
    rerender({ q: 'mid', enabled: false });
    expect(result.current).toEqual({ suggestions: [], forQuery: '', loading: false });
    rerender({ q: '   ', enabled: true });
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('counts a failed request as no suggestions', async () => {
    fetch.mockRejectedValueOnce(new Error('offline'));
    const { result } = renderHook(() => useCharacterSuggestions('mid'));
    await settle();
    expect(result.current).toEqual({ suggestions: [], forQuery: 'mid', loading: false });
  });
});
