import { describe, expect, it } from 'vitest';
import {
  addName, buildSearchIndex, buildSections, buildSeriesSuggestions, editableSeries, filterCharacters, fold, indexSeries,
  limitSections, listSeries, otherNames, sameList, searchKeys, seriesIdOfSection, seriesLabel, seriesSection,
  sortCharacters, MAX_NAMES,
} from './characterList';

const SERIES = [
  { id: 'blue_archive', en: 'Blue Archive', zh: '蔚蓝档案', own: false },
  { id: 'arknights', en: 'Arknights', zh: '明日方舟', own: false },
  { id: 'own:mystory', en: 'My Story', zh: null, own: true },
];

const make = (id, over = {}) => ({
  id, en: id, zh: null, name: null, own: false, count: 1, series: [], names: [], mine: [], series_text: null, ...over,
});

const MIDORI = make('d:1', { en: 'Midori', zh: '才羽绿', count: 23, series: ['blue_archive'], names: ['さいばミドリ'], mine: ['midori-chan'] });
const MOMOI = make('d:2', { en: 'Momoi', zh: '才羽桃井', count: 1203, series: ['blue_archive'] });
const AMIYA = make('d:3', { en: 'Amiya', zh: '阿米娅', count: 5, series: ['arknights'] });
const KEI = make('s:aa', { en: null, name: 'Kei', own: true, count: 27, series: ['own:mystory'], series_text: 'My Story' });
const LONER = make('s:bb', { en: null, name: 'Loner', own: true, count: 0 });
const CHARACTERS = [MIDORI, MOMOI, AMIYA, KEI, LONER];

const byId = indexSeries(CHARACTERS, SERIES);
const ids = (list) => list.map((character) => character.id);

describe('fold', () => {
  it('ignores case, width and the separators people leave out', () => {
    expect(fold('Ｂlue_Ar-chive · ・')).toBe('bluearchive');
    expect(fold(null)).toBe('');
    expect(fold('才羽 绿')).toBe('才羽绿');
  });
});

describe('sections', () => {
  it('make a section id for a series and read it back', () => {
    expect(seriesSection('own:x')).toBe('series:own:x');
    expect(seriesIdOfSection('series:own:x')).toBe('own:x');
    expect(seriesIdOfSection('all')).toBeNull();
    expect(seriesIdOfSection(undefined)).toBeNull();
  });
});

describe('indexSeries and seriesLabel', () => {
  it('indexes the series of the list and makes up one a character names that the list left out', () => {
    const stray = make('d:9', { series: ['own:ghost'], series_text: 'Ghost Town' });
    const index = indexSeries([stray, make('d:8', { series: ['lost'] })], SERIES);
    expect(index.get('arknights').zh).toBe('明日方舟');
    expect(index.get('own:ghost')).toMatchObject({ en: 'Ghost Town', own: true });
    expect(index.get('lost')).toMatchObject({ en: 'lost', own: false });
  });

  it('names the first series in the interface language, else the text the user wrote', () => {
    expect(seriesLabel(MIDORI, byId, 'en')).toBe('Blue Archive');
    expect(seriesLabel(MIDORI, byId, 'zh-CN')).toBe('蔚蓝档案');
    expect(seriesLabel(KEI, byId, 'zh-CN')).toBe('My Story');
    expect(seriesLabel(LONER, byId, 'en')).toBe('');
    expect(seriesLabel(make('x', { series_text: 'Text only' }), byId, 'en')).toBe('Text only');
  });

  it('gives the text of the series field: what the user wrote, else the name of the series', () => {
    expect(editableSeries(KEI, byId, 'en')).toBe('My Story');
    expect(editableSeries(LONER, byId, 'en')).toBe('');
  });
});

describe('search', () => {
  const keys = buildSearchIndex(CHARACTERS, byId);
  const find = (text, section = 'all') => ids(filterCharacters(CHARACTERS, { section, needle: fold(text), keys }));

  it('holds every name of a character, folded', () => {
    expect(searchKeys(MIDORI, byId)).toEqual(
      expect.arrayContaining(['midori', '才羽绿', 'さいばミドリ', 'midorichan', 'bluearchive', '蔚蓝档案'])
    );
    expect(searchKeys(KEI, byId)).toEqual(expect.arrayContaining(['kei', 'mystory']));
  });

  it('finds by name in either language, by a name of the catalogue and by one the user gave', () => {
    expect(find('midori')).toEqual(['d:1']);
    expect(find('才羽绿')).toEqual(['d:1']);
    expect(find('さいば')).toEqual(['d:1']);
    expect(find('Midori Chan')).toEqual(['d:1']);
    expect(find('kei')).toEqual(['s:aa']);
  });

  it('finds the characters of a series by its name, in either language', () => {
    expect(find('blue archive')).toEqual(['d:1', 'd:2']);
    expect(find('明日方舟')).toEqual(['d:3']);
    expect(find('my story')).toEqual(['s:aa']);
  });

  it('covers every character whatever the section while there is text', () => {
    expect(find('amiya', 'own')).toEqual(['d:3']);
    expect(find('amiya', 'series:blue_archive')).toEqual(['d:3']);
  });

  it('finds nothing for text nobody has', () => {
    expect(find('zzz')).toEqual([]);
  });

  it('filters by section without text', () => {
    expect(find('', 'all')).toHaveLength(5);
    expect(find('', 'own')).toEqual(['s:aa', 's:bb']);
    expect(find('', 'series:blue_archive')).toEqual(['d:1', 'd:2']);
    expect(find('', 'series:own:mystory')).toEqual(['s:aa']);
  });
});

describe('sortCharacters', () => {
  const list = [MIDORI, MOMOI, AMIYA, KEI, LONER];

  it('sorts by pictures both ways, ties by name', () => {
    expect(ids(sortCharacters(list, 'most', 'en'))).toEqual(['d:2', 's:aa', 'd:1', 'd:3', 's:bb']);
    expect(ids(sortCharacters([...list, make('d:4', { en: 'Aoi', count: 5 })], 'fewest', 'en')))
      .toEqual(['s:bb', 'd:3', 'd:4', 'd:1', 's:aa', 'd:2']);
  });

  it('sorts by name both ways, in the interface language', () => {
    expect(ids(sortCharacters(list, 'az', 'en'))).toEqual(['d:3', 's:aa', 's:bb', 'd:1', 'd:2']);
    expect(ids(sortCharacters(list, 'za', 'en'))).toEqual(['d:2', 'd:1', 's:bb', 's:aa', 'd:3']);
    // Pinyin order of the Chinese names: 阿米娅 (a), 才羽绿 (lu), 才羽桃井 (tao)
    expect(ids(sortCharacters([MIDORI, MOMOI, AMIYA], 'az', 'zh-CN'))).toEqual(['d:3', 'd:1', 'd:2']);
  });

  it('does not change the list it is given', () => {
    const copy = [...list];
    sortCharacters(list, 'za', 'en');
    expect(list).toEqual(copy);
  });
});

describe('listSeries', () => {
  it('counts characters and pictures per series, sorted like the cards', () => {
    expect(listSeries(CHARACTERS, byId, { sort: 'most', language: 'en' })).toEqual([
      { id: 'blue_archive', label: 'Blue Archive', count: 2, pictures: 1226 },
      { id: 'own:mystory', label: 'My Story', count: 1, pictures: 27 },
      { id: 'arknights', label: 'Arknights', count: 1, pictures: 5 },
    ]);
    expect(listSeries(CHARACTERS, byId, { sort: 'fewest', language: 'en' }).map((entry) => entry.id))
      .toEqual(['arknights', 'own:mystory', 'blue_archive']);
    expect(listSeries(CHARACTERS, byId, { sort: 'az', language: 'en' }).map((entry) => entry.label))
      .toEqual(['Arknights', 'Blue Archive', 'My Story']);
    expect(listSeries(CHARACTERS, byId, { sort: 'za', language: 'zh-CN' }).map((entry) => entry.id)).toHaveLength(3);
  });

  it('leaves out a series nobody is in', () => {
    expect(listSeries([LONER], byId, { sort: 'most', language: 'en' })).toEqual([]);
  });
});

describe('buildSections', () => {
  const options = { seriesById: byId, language: 'en' };

  it('puts the own characters first under their own heading in All and in a search', () => {
    const sorted = sortCharacters(CHARACTERS, 'most', 'en');
    const sections = buildSections(sorted, { section: 'all', searching: false, ...options });
    expect(sections.map((section) => [section.kind, section.count])).toEqual([['own', 2], ['found', 3]]);
    expect(ids(sections[0].items)).toEqual(['s:aa', 's:bb']);
    expect(buildSections(sorted, { section: 'own', searching: true, ...options }).map((section) => section.kind))
      .toEqual(['own', 'found']);
  });

  it('has no headings when there is only one kind', () => {
    expect(buildSections([MIDORI, MOMOI], { section: 'all', searching: false, ...options }).map((section) => section.kind)).toEqual([null]);
    expect(buildSections([KEI], { section: 'all', searching: false, ...options }).map((section) => section.kind)).toEqual(['own']);
  });

  it('has the own ones first and no headings in a series', () => {
    const sections = buildSections([MIDORI, KEI, MOMOI], { section: 'series:blue_archive', searching: false, ...options });
    expect(sections).toHaveLength(1);
    expect(sections[0].kind).toBeNull();
    expect(ids(sections[0].items)).toEqual(['s:aa', 'd:1', 'd:2']);
  });

  it('has one heading per series under Your characters, those without a series last', () => {
    const other = make('s:cc', { name: 'Other', own: true, series: ['arknights'] });
    const sections = buildSections([LONER, KEI, other], { section: 'own', searching: false, ...options });
    expect(sections.map((section) => [section.kind, section.label, ids(section.items)])).toEqual([
      ['series', 'Arknights', ['s:cc']],
      ['series', 'My Story', ['s:aa']],
      ['noSeries', '', ['s:bb']],
    ]);
  });

  it('is empty for no characters', () => {
    expect(buildSections([], { section: 'all', searching: false, ...options })).toEqual([]);
  });
});

describe('limitSections', () => {
  const sections = [
    { key: 'a', count: 3, items: [1, 2, 3] },
    { key: 'b', count: 2, items: [4, 5] },
  ];

  it('keeps the first items of the sections and the full count of each', () => {
    expect(limitSections(sections, 4)).toEqual([sections[0], { key: 'b', count: 2, items: [4] }]);
    expect(limitSections(sections, 2)).toEqual([{ key: 'a', count: 3, items: [1, 2] }]);
    expect(limitSections(sections, Infinity)).toEqual(sections);
    expect(limitSections(sections, 0)).toEqual([]);
  });
});

describe('otherNames', () => {
  it('lists the names of the catalogue except the one shown', () => {
    expect(otherNames(MIDORI, 'en')).toEqual(['才羽绿', 'さいばミドリ']);
    expect(otherNames(MIDORI, 'zh-CN')).toEqual(['Midori', 'さいばミドリ']);
    expect(otherNames({ ...MIDORI, name: '小绿' }, 'en')).toEqual(['Midori', '才羽绿', 'さいばミドリ']);
    expect(otherNames(KEI, 'en')).toEqual([]);
  });
});

describe('buildSeriesSuggestions', () => {
  const all = [{ en: 'Arknights', zh: '明日方舟' }, { en: 'Blue Archive', zh: '蔚蓝档案' }, { en: 'Bleach', zh: null }];

  it('lists the series of the list first, then the catalogue, each series once', () => {
    const suggestions = buildSeriesSuggestions(SERIES, all, 'en');
    expect(suggestions.map((entry) => entry.value)).toEqual(['Blue Archive', 'Arknights', 'My Story', 'Bleach']);
    expect(suggestions[0]).toEqual({
      value: 'Blue Archive', label: 'Blue Archive', hint: '蔚蓝档案', match: ['Blue Archive', '蔚蓝档案'],
    });
    expect(suggestions[2].hint).toBe('');
  });

  it('shows the Chinese name when the interface is Chinese, and finds by both', () => {
    const [first] = buildSeriesSuggestions(SERIES, all, 'zh-CN');
    expect(first).toEqual({ value: '蔚蓝档案', label: '蔚蓝档案', hint: 'Blue Archive', match: ['Blue Archive', '蔚蓝档案'] });
  });

  it('copes with no lists', () => {
    expect(buildSeriesSuggestions(undefined, undefined, 'en')).toEqual([]);
  });
});

describe('addName and sameList', () => {
  it('adds a trimmed name, unless it is empty, a repeat in any case or width, or the list is full', () => {
    expect(addName(['a'], '  b ')).toEqual(['a', 'b']);
    expect(addName(['a'], '   ')).toEqual(['a']);
    expect(addName(['Ab'], 'ａｂ')).toEqual(['Ab']);
    const full = Array.from({ length: MAX_NAMES }, (_, index) => `n${index}`);
    expect(addName(full, 'more')).toBe(full);
  });

  it('compares lists in order', () => {
    expect(sameList(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(sameList(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(sameList(['a'], ['a', 'b'])).toBe(false);
  });
});
