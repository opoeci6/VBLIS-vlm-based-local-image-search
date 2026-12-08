import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useMediaSearch } from './useMediaSearch';

const API = 'http://127.0.0.1:8000';

const imageHit = (path, extra = {}) => ({ path, media_type: 'image', score: 0.9, ...extra });
const libraryItem = (path) => ({ path, media_type: 'image', score: null, score_kind: 'none', taken_at: '2024-03-12T10:00:00' });
const jsonResponse = (body) => ({ ok: true, json: async () => body });
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

const ONE = { characters: ['d:1'] };
const TWO = { characters: ['d:1', 'd:2'] };

// Searches started from the search box carry the filters of a change that has not rendered yet.
describe('useMediaSearch.searchWith', () => {
  let fetchMock;

  const renderWith = (filters = null) => {
    const setToast = vi.fn();
    const onSearchStart = vi.fn();
    const hook = renderHook(
      (props) => useMediaSearch({ setToast, onSearchStart, onClose: vi.fn(), filters: props.filters }),
      { initialProps: { filters } }
    );
    return { ...hook, setToast, onSearchStart };
  };

  const urls = () => fetchMock.mock.calls.map(([url]) => String(url).replace(API, ''));
  const bodyOf = (index) => JSON.parse(fetchMock.mock.calls[index][1].body);
  const settle = (ms = 1000) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const textSearch = async (hook, query, payload = { results: [imageHit('/a.jpg')], query_ref: 'ref-1' }) => {
    fetchMock.mockResolvedValueOnce(jsonResponse(payload));
    act(() => hook.result.current.setQuery(query));
    await act(async () => { await hook.result.current.handleSearch({ preventDefault: vi.fn() }); });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('browses the library with the new filters when nothing was searched, and the filters change adds no request', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ results: [libraryItem('/a.jpg')], total: 1 }));
    const hook = renderWith(null);

    await act(async () => { await hook.result.current.searchWith('', ONE); });
    hook.rerender({ filters: ONE });
    await settle();

    expect(urls()).toEqual(['/browse']);
    expect(bodyOf(0)).toEqual({ sort: 'newest', filters: ONE });
    expect(hook.result.current.isBrowsing).toBe(true);
    expect(hook.result.current.showSearchResults).toBe(true);
    expect(hook.result.current.query).toBe('');
  });

  it('does not re-run the old text search, nor repeat itself, when the chip renders before the response', async () => {
    const hook = renderWith(null);
    await textSearch(hook, 'cat');

    const library = deferred();
    fetchMock.mockReturnValueOnce(library.promise);
    let search;
    act(() => { search = hook.result.current.searchWith('', ONE); });
    hook.rerender({ filters: ONE });
    await act(async () => {
      library.resolve(jsonResponse({ results: [libraryItem('/b.jpg')], total: 1 }));
      await search;
    });
    await settle();

    expect(urls()).toEqual(['/search', '/browse']);
    expect(bodyOf(1).filters).toEqual(ONE);
    expect(hook.result.current.results.map(r => r.path)).toEqual(['/b.jpg']);
  });

  it('does not repeat the search when the response lands before the chip renders', async () => {
    const hook = renderWith(null);
    await textSearch(hook, 'cat');

    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [libraryItem('/b.jpg')], total: 1 }));
    await act(async () => { await hook.result.current.searchWith('', ONE); });
    hook.rerender({ filters: ONE });
    await settle();

    expect(urls()).toEqual(['/search', '/browse']);
  });

  it('does not re-run a picture search through /search/ref either', async () => {
    const hook = renderWith(null);
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [imageHit('/a.jpg')], query_ref: 'img-ref' }));
    await act(async () => { await hook.result.current.handleImageDrop(new File(['x'], 'cat.png', { type: 'image/png' })); });

    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [libraryItem('/b.jpg')], total: 1 }));
    await act(async () => { await hook.result.current.searchWith('', ONE); });
    hook.rerender({ filters: ONE });
    await settle();

    expect(urls()).toEqual(['/search/image?top_k=50&min_score=0.7', '/browse']);
    expect(hook.result.current.imageSearchContext).toBeNull();
  });

  it('runs a text search within the filters, and shows the text in the box', async () => {
    const hook = renderWith(ONE);
    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [libraryItem('/b.jpg')], total: 1 }));
    await act(async () => { await hook.result.current.searchWith('', ONE); });

    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [imageHit('/c.jpg')], query_ref: 'r' }));
    // "Search as words instead": the chip goes, the words come back.
    await act(async () => { await hook.result.current.searchWith('小绿', null); });
    hook.rerender({ filters: null });
    await settle();

    expect(urls()).toEqual(['/browse', '/search']);
    expect(bodyOf(1)).toEqual({ query: '小绿', top_k: 50, min_score: 0.1 });
    expect(hook.result.current.query).toBe('小绿');
    expect(hook.result.current.isBrowsing).toBe(false);
  });

  it('adds a second character to the library of the first in one request', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ results: [libraryItem('/a.jpg')], total: 1 }));
    const hook = renderWith(null);
    await act(async () => { await hook.result.current.searchWith('', ONE); });
    hook.rerender({ filters: ONE });
    await act(async () => { await hook.result.current.searchWith('', TWO); });
    hook.rerender({ filters: TWO });
    await settle();

    expect(urls()).toEqual(['/browse', '/browse']);
    expect(bodyOf(1).filters).toEqual(TWO);
  });

  it('an ordinary filter change after it still re-runs the search', async () => {
    fetchMock.mockResolvedValue(jsonResponse({ results: [libraryItem('/a.jpg')], total: 1 }));
    const hook = renderWith(null);
    await act(async () => { await hook.result.current.searchWith('', ONE); });
    hook.rerender({ filters: ONE });
    hook.rerender({ filters: { ...ONE, media_type: 'video' } });
    await settle();

    expect(urls()).toEqual(['/browse', '/browse']);
    expect(bodyOf(1).filters).toEqual({ ...ONE, media_type: 'video' });
  });

  it('drops the response of a search that a pick overtook', async () => {
    const slow = deferred();
    fetchMock.mockReturnValueOnce(slow.promise);
    const hook = renderWith(null);
    act(() => hook.result.current.setQuery('cat'));
    let first;
    act(() => { first = hook.result.current.handleSearch({ preventDefault: vi.fn() }); });

    fetchMock.mockResolvedValueOnce(jsonResponse({ results: [libraryItem('/library.jpg')], total: 1 }));
    await act(async () => { await hook.result.current.searchWith('', ONE); });
    hook.rerender({ filters: ONE });
    await act(async () => {
      slow.resolve(jsonResponse({ results: [imageHit('/cat.jpg')], query_ref: 'old' }));
      await first;
    });
    await settle();

    expect(hook.result.current.results.map(r => r.path)).toEqual(['/library.jpg']);
    expect(urls()).toEqual(['/search', '/browse']);
    expect(hook.result.current.isSearching).toBe(false);
  });

  it('keeps the results when the new search fails, and says so', async () => {
    const hook = renderWith(null);
    await textSearch(hook, 'cat');
    fetchMock.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
    await act(async () => { await hook.result.current.searchWith('', ONE); });
    hook.rerender({ filters: ONE });
    await settle();

    expect(hook.setToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }));
    expect(urls()).toEqual(['/search', '/browse']);
    expect(hook.result.current.isSearching).toBe(false);
  });

  it('is stable', () => {
    const hook = renderWith(null);
    const first = hook.result.current.searchWith;
    hook.rerender({ filters: ONE });
    expect(hook.result.current.searchWith).toBe(first);
  });

  it('sends the characters when finding more frames of a video', async () => {
    const hook = renderWith(ONE);
    await textSearch(hook, 'cat', { results: [{ path: '/v.mp4', media_type: 'video', timestamp_seconds: 5, score: 0.7 }], query_ref: 'ref-1' });
    fetchMock.mockResolvedValueOnce(jsonResponse({ path: '/v.mp4', frames: [{ path: '/v.mp4', media_type: 'video', timestamp_seconds: 5, score: 0.7, id: 'f' }], total_frames: 1 }));
    await act(async () => { await hook.result.current.expandVideo('/v.mp4'); });

    expect(urls()[1]).toBe('/search/video');
    expect(bodyOf(1)).toEqual({ path: '/v.mp4', min_score: 0.1, query_ref: 'ref-1', query: 'cat', characters: ['d:1'] });

    hook.rerender({ filters: { media_type: 'video' } });
    fetchMock.mockResolvedValueOnce(jsonResponse({ path: '/v.mp4', frames: [], total_frames: 0 }));
    await act(async () => { await hook.result.current.expandVideo('/v.mp4'); });
    expect(bodyOf(2)).not.toHaveProperty('characters');
  });
});
