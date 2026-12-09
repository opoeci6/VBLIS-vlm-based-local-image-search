import { describe, expect, it } from 'vitest';
import {
  MAX_CHARACTERS, addCharacter, characterName, characterOtherName, isCharacterSelected, removeCharacter, seriesLine,
  seriesName, syncCharacters, toCharacterEntry, toggleCharacter,
} from './characterNames';

const MIDORI = { id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false };
const NAMED = { ...MIDORI, name: '小绿' };
const UNTRANSLATED = { id: 'd:2', en: 'Kula Diamond', zh: null, name: null, own: false };
const OWN = { id: `s:${'a'.repeat(32)}`, en: null, zh: null, name: 'ATRI', own: true };

describe('characterName', () => {
  it('follows the interface language', () => {
    expect(characterName(MIDORI, 'en')).toBe('Midori');
    expect(characterName(MIDORI, 'zh-CN')).toBe('才羽绿');
  });

  it('falls back to English, prefers the name the user gave, and survives nothing', () => {
    expect(characterName(UNTRANSLATED, 'zh-CN')).toBe('Kula Diamond');
    expect(characterName(NAMED, 'en')).toBe('小绿');
    expect(characterName(OWN, 'zh-CN')).toBe('ATRI');
    expect(characterName(null, 'en')).toBe('');
    expect(characterName({ id: 'd:3' }, 'en')).toBe('');
  });
});

describe('characterOtherName', () => {
  it('is a second name that does not repeat the shown one', () => {
    expect(characterOtherName(MIDORI, 'en')).toBe('才羽绿');
    expect(characterOtherName(MIDORI, 'zh-CN')).toBe('Midori');
    expect(characterOtherName(NAMED, 'zh-CN')).toBe('才羽绿');
    expect(characterOtherName(UNTRANSLATED, 'zh-CN')).toBe('');
    expect(characterOtherName(OWN, 'en')).toBe('');
    expect(characterOtherName(null, 'en')).toBe('');
  });
});

describe('series names', () => {
  it('follow the interface language', () => {
    const series = { id: 'blue_archive', en: 'Blue Archive', zh: '蔚蓝档案' };
    expect(seriesName(series, 'en')).toBe('Blue Archive');
    expect(seriesName(series, 'zh-CN')).toBe('蔚蓝档案');
    expect(seriesName({ id: 'x', en: 'X', zh: null }, 'zh-CN')).toBe('X');
    expect(seriesName(null, 'en')).toBe('');
    expect(seriesLine([series, { id: 'x', en: 'X', zh: null }], 'en')).toBe('Blue Archive, X');
    expect(seriesLine([], 'en')).toBe('');
    expect(seriesLine(undefined, 'en')).toBe('');
  });
});

describe('the selection', () => {
  it('keeps only what a chip needs', () => {
    expect(toCharacterEntry({ ...MIDORI, count: 3, series: [], exact: true })).toEqual(MIDORI);
    expect(toCharacterEntry({ id: 'd:9' })).toEqual({ id: 'd:9', en: null, zh: null, name: null, own: false });
  });

  it('adds, removes and toggles', () => {
    const one = addCharacter([], MIDORI);
    expect(one).toEqual([MIDORI]);
    expect(isCharacterSelected(one, 'd:1')).toBe(true);
    expect(toggleCharacter(one, OWN)).toEqual([MIDORI, OWN]);
    expect(toggleCharacter(one, MIDORI)).toEqual([]);
    expect(removeCharacter(one, 'd:1')).toEqual([]);
  });

  it('returns the same array when nothing changes', () => {
    const one = addCharacter([], MIDORI);
    expect(addCharacter(one, MIDORI)).toBe(one);
    expect(removeCharacter(one, 'd:2')).toBe(one);
    const full = Array.from({ length: MAX_CHARACTERS }, (_, i) => ({ ...MIDORI, id: `d:${i}` }));
    expect(addCharacter(full, OWN)).toBe(full);
  });

  it('follows the names of the characters there are, and drops deleted ones of the user', () => {
    const selected = [MIDORI, OWN, UNTRANSLATED];
    expect(syncCharacters(selected, [NAMED, { ...OWN, name: 'Atri', count: 3 }])).toEqual([NAMED, { ...OWN, name: 'Atri' }, UNTRANSLATED]);
    expect(syncCharacters(selected, [MIDORI])).toEqual([MIDORI, UNTRANSLATED]);
    expect(syncCharacters(selected, [MIDORI, OWN])).toBe(selected);
  });
});
