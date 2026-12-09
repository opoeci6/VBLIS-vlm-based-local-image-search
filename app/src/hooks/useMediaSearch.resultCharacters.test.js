import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useMediaSearch } from './useMediaSearch';

const MIDORI = { id: 'd:1', en: 'Midori', zh: null, name: null, own: false, source: 'auto' };
const MOMOI = { id: 'd:2', en: 'Momoi', zh: null, name: null, own: false, source: 'auto' };
const jsonResponse = (body) => ({ ok: true, json: async () => body });

describe('useMediaSearch.setResultCharacters', () => {
  let fetchMock;

  beforeEach(() => {
    localStorage.clear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const searchWith = async (results) => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ results, query_ref: 'r' }));
    const hook = renderHook(() => useMediaSearch({ setToast: vi.fn(), filters: null }));
    act(() => hook.result.current.setQuery('cat'));
    await act(async () => { await hook.result.current.handleSearch({ preventDefault: vi.fn() }); });
    return hook;
  };

  const image = (path, characters) => ({ path, media_type: 'image', score: 0.9, id: path, characters });
  const frame = (ts) => ({ path: '/v.mp4', media_type: 'video', timestamp_seconds: ts, score: 0.5, id: `v${ts}`, characters: [MIDORI] });

  it('replaces the list of every result with that path and keeps the others as they were', async () => {
    const hook = await searchWith([image('/a.jpg', [MIDORI]), image('/b.jpg', [MOMOI]), frame(1), frame(2)]);
    const before = hook.result.current.results;

    act(() => hook.result.current.setResultCharacters('/v.mp4', [MOMOI]));
    const after = hook.result.current.results;
    expect(after[2].characters).toEqual([MOMOI]);
    expect(after[3].characters).toEqual([MOMOI]);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(hook.result.current.videoGroups[0].frames.map(f => f.characters)).toEqual([[MOMOI], [MOMOI]]);
  });

  it('can empty the list', async () => {
    const hook = await searchWith([image('/a.jpg', [MIDORI])]);
    act(() => hook.result.current.setResultCharacters('/a.jpg', []));
    expect(hook.result.current.results[0].characters).toEqual([]);
  });

  it('changes nothing for a path that is not in the results', async () => {
    const hook = await searchWith([image('/a.jpg', [MIDORI])]);
    const before = hook.result.current.results;
    act(() => hook.result.current.setResultCharacters('/other.jpg', []));
    expect(hook.result.current.results).toBe(before);
  });

  it('is stable', async () => {
    const hook = await searchWith([image('/a.jpg', [MIDORI])]);
    const first = hook.result.current.setResultCharacters;
    act(() => hook.result.current.setResultCharacters('/a.jpg', []));
    expect(hook.result.current.setResultCharacters).toBe(first);
  });

  it('also reaches frames loaded with "Find more frames"', async () => {
    const hook = await searchWith([frame(1)]);
    fetchMock.mockResolvedValueOnce(jsonResponse({ path: '/v.mp4', frames: [frame(1), frame(7)], total_frames: 2 }));
    await act(async () => { await hook.result.current.expandVideo('/v.mp4'); });
    expect(hook.result.current.videoGroups[0].frames).toHaveLength(2);

    act(() => hook.result.current.setResultCharacters('/v.mp4', []));
    expect(hook.result.current.videoGroups[0].frames.map(f => f.characters)).toEqual([[], []]);
  });
});
