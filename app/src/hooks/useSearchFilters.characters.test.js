import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useSearchFilters } from './useSearchFilters';

const MIDORI = { id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false, count: 23, series: [], preview: null };
const MOMOI = { id: 'd:2', en: 'Momoi', zh: '才羽桃井', name: null, own: false };
const MINE = { id: 's:' + 'a'.repeat(32), en: null, zh: null, name: 'Mine', own: true };

describe('useSearchFilters: characters', () => {
  let setToast;

  beforeEach(() => {
    setToast = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const render = (props = {}) => renderHook((p) => useSearchFilters({ setToast, charactersReady: true, ...p }), { initialProps: props });

  it('keeps entries with their names, sends the ids sorted and counts them as one kind', () => {
    const { result } = render();
    expect(result.current.characters).toEqual([]);

    act(() => result.current.toggleCharacter(MOMOI));
    act(() => result.current.toggleCharacter(MIDORI));
    expect(result.current.characters).toEqual([
      { id: 'd:2', en: 'Momoi', zh: '才羽桃井', name: null, own: false },
      { id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false },
    ]);
    expect(result.current.requestFilters).toEqual({ characters: ['d:1', 'd:2'] });
    expect(result.current.activeCount).toBe(1);

    act(() => result.current.toggleCharacter(MIDORI));
    expect(result.current.requestFilters).toEqual({ characters: ['d:2'] });
    act(() => result.current.toggleCharacter(MOMOI));
    expect(result.current.requestFilters).toBeNull();
  });

  it('follows the characters there are: new names, and no deleted ones', () => {
    const { result } = render();
    act(() => result.current.addCharacter(MIDORI));
    act(() => result.current.addCharacter(MINE));
    act(() => { result.current.syncCharacters([{ ...MIDORI, name: 'Greenie' }]); });
    expect(result.current.characters.map(entry => entry.name)).toEqual(['Greenie']);
    expect(result.current.requestFilters).toEqual({ characters: ['d:1'] });
  });

  it('is not part of the filter chips, and detailsFilterActive ignores it', () => {
    const { result } = render();
    act(() => result.current.addCharacter(MIDORI));
    act(() => result.current.setMediaType('video'));
    expect(result.current.chips.map(chip => chip.label)).toEqual(['Videos only']);
    expect(result.current.activeCount).toBe(2);
    expect(result.current.detailsFilterActive).toBe(false);
  });

  it('answers a change with the filters that hold afterwards, before it has rendered', () => {
    const { result } = render();
    act(() => result.current.setMediaType('image'));

    let added;
    let removed;
    let cleared;
    act(() => {
      added = result.current.addCharacter(MIDORI);
      // A second pick in the same tick sees the first.
      result.current.addCharacter(MOMOI);
    });
    expect(added).toMatchObject({ filters: { media_type: 'image', characters: ['d:1'] }, changed: true, status: 'added', key: 'd:1' });
    expect(result.current.requestFilters).toEqual({ media_type: 'image', characters: ['d:1', 'd:2'] });

    act(() => { removed = result.current.removeCharacter('d:1'); });
    expect(removed).toMatchObject({ filters: { media_type: 'image', characters: ['d:2'] }, changed: true });
    act(() => { cleared = result.current.clearCharacters(); });
    expect(cleared).toMatchObject({ filters: { media_type: 'image' }, changed: true });
    act(() => { cleared = result.current.clearCharacters(); });
    expect(cleared.changed).toBe(false);
    act(() => { removed = result.current.removeCharacter('d:9'); });
    expect(removed.changed).toBe(false);
  });

  it('says "present" for a character that is selected already, and changes nothing', () => {
    const { result } = render();
    act(() => result.current.addCharacter(MIDORI));
    const before = result.current.characters;
    let again;
    act(() => { again = result.current.addCharacter(MIDORI); });
    expect(again).toMatchObject({ status: 'present', changed: false });
    expect(result.current.characters).toBe(before);
    expect(setToast).not.toHaveBeenCalled();
  });

  it('takes ten at most and says so for the eleventh', () => {
    const { result } = render();
    act(() => {
      for (let n = 1; n <= 10; n += 1) result.current.addCharacter({ id: `d:${n}`, en: `C${n}` });
    });
    expect(result.current.characters).toHaveLength(10);
    let eleventh;
    act(() => { eleventh = result.current.addCharacter({ id: 'd:11', en: 'C11' }); });
    expect(eleventh).toMatchObject({ status: 'full', changed: false });
    expect(result.current.characters).toHaveLength(10);
    expect(setToast).toHaveBeenCalledWith({ message: 'You can pick up to 10 characters.', type: 'info' });
  });

  it('is cleared with everything else', () => {
    const { result } = render();
    act(() => {
      result.current.addCharacter(MINE);
      result.current.setMediaType('image');
    });
    act(() => result.current.clearAll());
    expect(result.current.characters).toEqual([]);
    expect(result.current.requestFilters).toBeNull();
  });

  it('stands in an empty list while finding characters is not ready, and drops the selection when it stops', () => {
    const { result, rerender } = render({ charactersReady: false });
    act(() => result.current.addCharacter(MIDORI));
    expect(result.current.characters).toEqual([]);
    expect(result.current.requestFilters).toBeNull();
    expect(result.current.activeCount).toBe(0);

    rerender({ charactersReady: true });
    act(() => result.current.addCharacter(MIDORI));
    expect(result.current.requestFilters).toEqual({ characters: ['d:1'] });

    rerender({ charactersReady: false });
    expect(result.current.characters).toEqual([]);
    expect(result.current.requestFilters).toBeNull();
    rerender({ charactersReady: true });
    expect(result.current.characters).toEqual([]);
  });

  it('keeps its actions stable', () => {
    const { result, rerender } = render();
    const { toggleCharacter, addCharacter, removeCharacter, clearCharacters, characters } = result.current;
    act(() => result.current.setMediaType('image'));
    rerender();
    expect(result.current.toggleCharacter).toBe(toggleCharacter);
    expect(result.current.addCharacter).toBe(addCharacter);
    expect(result.current.removeCharacter).toBe(removeCharacter);
    expect(result.current.clearCharacters).toBe(clearCharacters);
    expect(result.current.characters).toBe(characters);
  });
});
