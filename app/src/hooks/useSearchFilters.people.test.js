import { createElement } from 'react';
import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useSearchFilters } from './useSearchFilters';
import { SessionContext, buildNetworkSession } from '../session/sessionContext';
import { buildRequestFilters, countActiveFilters } from '../utils/searchFilters';
import { MAX_SELECTED_PEOPLE, choosePeople, syncSelectedPeople } from '../utils/peopleSelection';
import { ANNA, BEN } from '../test/peopleViewerFixtures';

const viewer = buildNetworkSession({ role: 'viewer', permissions: { people: true } }, () => {}, () => {});

const render = (props = { peopleReady: true }, session) => renderHook(
  (hookProps) => useSearchFilters(hookProps),
  {
    initialProps: props,
    wrapper: session ? ({ children }) => createElement(SessionContext.Provider, { value: session }, children) : undefined,
  },
);

describe('the chosen people', () => {
  it('are sent as their ids, counted as one filter, and have no chip among the other filters', () => {
    const { result } = render();
    let filters;
    act(() => { ({ filters } = result.current.setPeople([BEN, ANNA])); });
    expect(filters).toEqual({ people: [ANNA.id, BEN.id] });
    expect(result.current.requestFilters).toEqual({ people: [ANNA.id, BEN.id] });
    expect(result.current.people).toEqual([BEN, ANNA]);
    expect(result.current.activeCount).toBe(1);
    expect(result.current.chips).toEqual([]);
  });

  it('can be removed one by one, and are reset with the other filters', () => {
    const { result } = render();
    act(() => { result.current.setPeople([ANNA, BEN]); });
    let removed;
    act(() => { removed = result.current.removePerson(ANNA.id); });
    expect(removed).toEqual({ filters: { people: [BEN.id] }, changed: true });
    act(() => { removed = result.current.removePerson('p:none'); });
    expect(removed.changed).toBe(false);
    act(() => { result.current.clearAll(); });
    expect(result.current.people).toEqual([]);
    expect(result.current.requestFilters).toBeNull();
  });

  it('are at most ten, without doubles and without people whose id is not known yet', () => {
    const many = Array.from({ length: 14 }, (_, index) => ({ id: `p:${index}`, name: `P${index}`, photos: 1 }));
    expect(choosePeople(many)).toHaveLength(MAX_SELECTED_PEOPLE);
    expect(choosePeople([ANNA, ANNA, { id: null, name: 'new' }])).toEqual([ANNA]);
  });

  it('follow a new name and go when the person is gone', () => {
    const { result } = render();
    act(() => { result.current.setPeople([ANNA, BEN]); });
    const before = result.current.people;
    act(() => { result.current.syncPeople([{ ...ANNA, photos: 2 }, { ...BEN, photos: 1 }]); });
    expect(result.current.people).toBe(before);
    act(() => { result.current.syncPeople([{ ...ANNA, name: 'Anna Lee' }]); });
    expect(result.current.people).toEqual([{ id: ANNA.id, name: 'Anna Lee' }]);
    const list = [ANNA];
    expect(syncSelectedPeople(list, [ANNA])).toBe(list);
  });

  it('are dropped when People in photos is not ready any more, and do not come back', () => {
    const { result, rerender } = render();
    act(() => { result.current.setPeople([ANNA]); });
    rerender({ peopleReady: false });
    expect(result.current.people).toEqual([]);
    expect(result.current.requestFilters).toBeNull();
    rerender({ peopleReady: true });
    expect(result.current.people).toEqual([]);
  });

  it('are never sent while not ready', () => {
    const { result } = render({ peopleReady: false });
    let filters;
    act(() => { ({ filters } = result.current.setPeople([ANNA])); });
    expect(filters).toBeNull();
  });

  it('work for a viewer with the permission', () => {
    const { result } = render({ peopleReady: true }, viewer);
    act(() => { result.current.setPeople([ANNA]); });
    expect(result.current.requestFilters).toEqual({ people: [ANNA.id] });
  });

  it('join the other filters of a request', () => {
    const state = {
      mediaType: 'image', folders: [], datePreset: null, orientations: [], formats: [], people: [BEN, ANNA],
    };
    expect(buildRequestFilters(state)).toEqual({ media_type: 'image', people: [ANNA.id, BEN.id] });
    expect(countActiveFilters(state)).toBe(2);
  });
});
