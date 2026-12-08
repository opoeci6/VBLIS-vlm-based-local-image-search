import { describe, expect, it } from 'vitest';
import { buildFilterChips, buildRequestFilters, charactersKey, countActiveFilters } from './searchFilters';

const state = (extra = {}) => ({
  mediaType: null,
  folders: [],
  datePreset: null,
  dateFrom: null,
  dateTo: null,
  orientations: [],
  formats: [],
  minMegapixels: null,
  duplicates: [],
  places: [],
  characters: [],
  ...extra,
});

const midori = { id: 'd:2', en: 'Midori', zh: '才羽绿', name: null, own: false };
const momoi = { id: 'd:1', en: 'Momoi', zh: null, name: null, own: false };

describe('search filters: characters', () => {
  it('sends the ids sorted, and nothing when there are none', () => {
    expect(buildRequestFilters(state({ characters: [midori, momoi] }))).toEqual({ characters: ['d:1', 'd:2'] });
    expect(buildRequestFilters(state({ characters: [] }))).toBeNull();
    const { characters: _unused, ...withoutField } = state();
    expect(buildRequestFilters(withoutField)).toBeNull();
  });

  it('counts them as one kind', () => {
    expect(countActiveFilters(state({ characters: [midori] }))).toBe(1);
    expect(countActiveFilters(state({ characters: [midori, momoi], mediaType: 'image' }))).toBe(2);
  });

  it('makes no filter chip', () => {
    expect(buildFilterChips(state({ characters: [midori] }), {}, null)).toEqual([]);
  });

  it('gives the same key whatever order they were picked in', () => {
    expect(charactersKey([midori, momoi])).toBe('d:1,d:2');
    expect(charactersKey([momoi, midori])).toBe('d:1,d:2');
    expect(charactersKey([])).toBe('');
    expect(charactersKey(undefined)).toBe('');
  });
});
