import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useMediaSearch } from './useMediaSearch';

const API = 'http://127.0.0.1:8000';
const imageHit = (path) => ({ id: path, path, media_type: 'image', score: 0.9, score_kind: 'similarity', hash: path });
const answer = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
const ONE = { characters: ['d:1'] };

// "Find similar" in the full-size view: a picture search with a picture of the index.
describe('useMediaSearch.findSimilar', () => {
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
  const requests = () => fetchMock.mock.calls.map(([url, init]) => [String(url).replace(API, ''), JSON.parse(init.body)]);
  const textSearch = async (hook, query) => {
    fetchMock.mockResolvedValueOnce(answer({ results: [imageHit('/cat.jpg')], query_ref: 'text-ref' }));
    act(() => hook.result.current.setQuery(query));
    await act(async () => { await hook.result.current.handleSearch({ preventDefault: vi.fn() }); });
    fetchMock.mockClear();
  };
  const find = async (hook, item) => {
    let done;
    await act(async () => { done = await hook.result.current.findSimilar(item); });
    return done;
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

  it('searches with the record, within the filters, and becomes a picture search', async () => {
    const hook = renderWith(ONE);
    await textSearch(hook, 'cat');
    fetchMock.mockResolvedValueOnce(answer({ results: [imageHit('/p/a.jpg'), imageHit('/p/b.jpg')], query_ref: 'similar-ref' }));

    expect(await find(hook, { id: 'rec-1', path: '/p/a.jpg', media_type: 'image' })).toBe(true);
    expect(requests()).toEqual([['/search/similar', { id: 'rec-1', top_k: 50, min_score: 0.7, filters: ONE }]]);
    const now = hook.result.current;
    expect(now.results.map(result => result.path)).toEqual(['/p/a.jpg', '/p/b.jpg']);
    expect(now.imageSearchContext).toBe('a.jpg');
    expect(now.query).toBe('');
    expect(now.isSearching).toBe(false);
    expect(hook.onSearchStart).toHaveBeenCalled();

    // A filter change repeats it by its reference, like any picture search.
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(answer({ results: [imageHit('/p/b.jpg')], query_ref: 'similar-ref' }));
    hook.rerender({ filters: null });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(requests()).toEqual([['/search/ref', { query_ref: 'similar-ref', top_k: 50, min_score: 0.7 }]]);
  });

  it('uses the path of an item without an id, and names the moment of a video frame', async () => {
    const hook = renderWith();
    fetchMock.mockResolvedValue(answer({ results: [imageHit('/p/a.jpg')], query_ref: 'r' }));
    await find(hook, { path: 'C:\\p\\a.jpg', media_type: 'image', isBrowsing: true });
    expect(requests()[0][1].id).toBe('C:\\p\\a.jpg');
    expect(hook.result.current.imageSearchContext).toBe('a.jpg');
    await find(hook, { id: 'video:x:72000', path: '/p/v.mp4', media_type: 'video', timestamp_seconds: 72 });
    expect(hook.result.current.imageSearchContext).toBe('v.mp4 (1:12)');
  });

  it.each([
    [404, "This picture isn't in the index, so similar ones can't be found."],
    [500, "Couldn't find similar pictures."],
  ])('keeps the search on screen after a %i, and says so', async (status, message) => {
    const hook = renderWith();
    await textSearch(hook, 'cat');
    fetchMock.mockResolvedValueOnce(answer({ detail: 'x' }, status));
    expect(await find(hook, { id: 'rec-1', path: '/p/a.jpg', media_type: 'image' })).toBe(false);
    expect(hook.setToast).toHaveBeenCalledWith({ message, type: 'error' });
    const now = hook.result.current;
    expect(now.results.map(result => result.path)).toEqual(['/cat.jpg']);
    expect(now.query).toBe('cat');
    expect(now.imageSearchContext).toBeNull();
    expect(now.isSearching).toBe(false);
  });

  it('gives way to a newer search', async () => {
    const hook = renderWith();
    let resolve;
    fetchMock.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    let pending;
    act(() => { pending = hook.result.current.findSimilar({ id: 'rec-1', path: '/p/a.jpg', media_type: 'image' }); });
    await textSearch(hook, 'cat');
    await act(async () => { resolve(answer({ results: [imageHit('/p/a.jpg')], query_ref: 'late' })); expect(await pending).toBe(false); });
    expect(hook.result.current.results.map(result => result.path)).toEqual(['/cat.jpg']);
    expect(hook.result.current.imageSearchContext).toBeNull();
  });
});
