// Pure helpers of the Characters window: search, sections, sorting and the series with their counts. Kept free of
// React so they are easy to test.
//
// A character of GET /characters/list: { id, en, zh, name, own, count, preview, series: [ids], names, mine,
// series_text, examples, needed }. A series: { id, en, zh, own }.
import { characterName, seriesName } from './characterNames';

export const SECTION_ALL = 'all';
export const SECTION_OWN = 'own';
export const SECTION_UNKNOWN = 'unknown';
export const SECTION_MORE = 'more';
const SERIES_PREFIX = 'series:';

export const seriesSection = (id) => `${SERIES_PREFIX}${id}`;
export const seriesIdOfSection = (section) => (
  typeof section === 'string' && section.startsWith(SERIES_PREFIX) ? section.slice(SERIES_PREFIX.length) : null
);

export const SORTS = ['most', 'fewest', 'az', 'za'];
export const DEFAULT_SORT = 'most';
export const VIEWS = ['grid', 'list'];
export const DEFAULT_VIEW = 'grid';

// The backend's limits (api/character_store.py: MAX_NAME_LENGTH, MAX_NAMES).
export const MAX_NAME_LENGTH = 80;
export const MAX_NAMES = 20;
// How many pictures VBLIS wants before it looks for more of a character of the user's own (the answer says so too).
export const NEEDED_PICTURES = 5;

// Compares names the way a person types them: width and case folded, no spaces or separators.
export const fold = (text) => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[\s_·・-]+/g, '');

// The same name, whatever its case or width (the backend judges a duplicate the same way).
export const sameName = (a, b) => String(a).normalize('NFKC').toLowerCase() === String(b).normalize('NFKC').toLowerCase();

export const nameOf = (character, language) => characterName(character, language) || character.id;

// The user's names with `typed` added, unless it is empty, a repeat or the list is full: then the same array.
export function addName(names, typed) {
  const text = String(typed ?? '').trim();
  if (!text || names.length >= MAX_NAMES || names.some((existing) => sameName(existing, text))) return names;
  return [...names, text];
}

export const sameList = (a, b) => a.length === b.length && a.every((entry, index) => entry === b[index]);

// The series of the list by id. One a character names that the list left out is made up from its id, so that a
// section and its label never go missing.
export function indexSeries(characters, series) {
  const byId = new Map();
  for (const entry of series ?? []) {
    if (entry?.id) byId.set(entry.id, entry);
  }
  for (const character of characters) {
    for (const id of character.series ?? []) {
      if (byId.has(id)) continue;
      const own = id.startsWith('own:');
      byId.set(id, { id, en: own ? (character.series_text || id.slice(4)) : id, zh: null, own });
    }
  }
  return byId;
}

// The series line of a character: its first series in the interface language, else the text the user wrote.
export function seriesLabel(character, seriesById, language) {
  const id = character.series?.[0];
  return (id && seriesName(seriesById.get(id), language)) || character.series_text || '';
}

// Everything a search can find a character by, folded: its names, the user's names, the names of its series.
export function searchKeys(character, seriesById) {
  const texts = [character.name, character.en, character.zh, character.series_text, ...(character.names ?? []), ...(character.mine ?? [])];
  for (const id of character.series ?? []) {
    const entry = seriesById.get(id);
    if (entry) texts.push(entry.en, entry.zh);
  }
  return [...new Set(texts.map(fold).filter(Boolean))];
}

// { character id -> folded texts }, made once per load of the list.
export const buildSearchIndex = (characters, seriesById) => new Map(
  characters.map((character) => [character.id, searchKeys(character, seriesById)])
);

// The characters of a section, or all those that match the text: while there is text, the section does not count.
export function filterCharacters(characters, { section, needle, keys }) {
  if (needle) return characters.filter((character) => keys.get(character.id)?.some((key) => key.includes(needle)));
  if (section === SECTION_OWN) return characters.filter((character) => character.own);
  const seriesId = seriesIdOfSection(section);
  if (seriesId) return characters.filter((character) => character.series?.includes(seriesId));
  return characters;
}

// A sorted copy. Names are compared in the interface language.
export function sortCharacters(characters, sort, language) {
  const collator = new Intl.Collator(language);
  const byName = (a, b) => collator.compare(nameOf(a, language), nameOf(b, language));
  const compare = {
    most: (a, b) => b.count - a.count || byName(a, b),
    fewest: (a, b) => a.count - b.count || byName(a, b),
    az: byName,
    za: (a, b) => byName(b, a),
  }[sort] ?? ((a, b) => b.count - a.count || byName(a, b));
  return [...characters].sort(compare);
}

// The series of the nav, each with its number of characters and of pictures, in the order of the sort: by pictures
// for the two count sorts, by name for the two name sorts.
export function listSeries(characters, seriesById, { sort, language }) {
  const found = new Map();
  for (const character of characters) {
    for (const id of character.series ?? []) {
      const entry = found.get(id) ?? { id, label: seriesName(seriesById.get(id), language) || id, count: 0, pictures: 0 };
      entry.count += 1;
      entry.pictures += character.count;
      found.set(id, entry);
    }
  }
  const collator = new Intl.Collator(language);
  const byLabel = (a, b) => collator.compare(a.label, b.label);
  const compare = {
    most: (a, b) => b.pictures - a.pictures || byLabel(a, b),
    fewest: (a, b) => a.pictures - b.pictures || byLabel(a, b),
    az: byLabel,
    za: (a, b) => byLabel(b, a),
  }[sort] ?? byLabel;
  return [...found.values()].sort(compare);
}

// The sections of what is shown, in order: [{ key, kind, label, count, items }]. `list` is sorted already.
//  - all and search: the user's own first under a heading, then those VBLIS found (a heading only when both exist)
//  - a series: the user's own first, no headings
//  - Your characters: one heading per series, the characters without one last
export function buildSections(list, { section, searching, seriesById, language }) {
  if (list.length === 0) return [];
  const make = (key, kind, items, label = '') => ({ key, kind, label, count: items.length, items });
  const mine = list.filter((character) => character.own);
  const others = list.filter((character) => !character.own);

  if (!searching && section === SECTION_OWN) {
    const bySeries = new Map();
    for (const character of list) {
      const key = character.series?.[0] ?? '';
      if (!bySeries.has(key)) bySeries.set(key, []);
      bySeries.get(key).push(character);
    }
    const collator = new Intl.Collator(language);
    return [...bySeries.entries()]
      .map(([key, items]) => (key
        ? make(`series:${key}`, 'series', items, seriesLabel(items[0], seriesById, language))
        : make('no-series', 'noSeries', items)))
      .sort((a, b) => Number(a.kind === 'noSeries') - Number(b.kind === 'noSeries') || collator.compare(a.label, b.label));
  }
  if (!searching && seriesIdOfSection(section)) return [make('list', null, [...mine, ...others])];
  if (mine.length === 0) return [make('found', null, others)];
  return [make('own', 'own', mine), ...(others.length > 0 ? [make('found', 'found', others)] : [])];
}

// The first `limit` characters of the sections, with each section's full `count` kept for its heading.
export function limitSections(sections, limit) {
  const out = [];
  let left = limit;
  for (const section of sections) {
    if (left <= 0) break;
    out.push(section.items.length <= left ? section : { ...section, items: section.items.slice(0, left) });
    left -= section.items.length;
  }
  return out;
}

// The other names of a character: those the catalogue knows, not the one shown.
export function otherNames(character, language) {
  const shown = characterName(character, language);
  return [...new Set([character.en, character.zh, ...(character.names ?? [])].filter((name) => name && name !== shown))];
}

// Suggestions for a series field: the series of the list first, then every series of the catalogue. One entry per
// series (the same English name once), in the interface language, to be found by either name.
export function buildSeriesSuggestions(series, allSeries, language) {
  const seen = new Set();
  const out = [];
  for (const entry of [...(series ?? []), ...(allSeries ?? [])]) {
    const key = fold(entry.en || entry.zh);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const label = seriesName(entry, language);
    out.push({
      value: label,
      label,
      hint: [entry.en, entry.zh].find((name) => name && name !== label) ?? '',
      match: [entry.en, entry.zh].filter(Boolean),
    });
  }
  return out;
}

// The text of the series field when editing: what the user wrote, else the series' name.
export const editableSeries = (character, seriesById, language) => character.series_text ?? seriesLabel(character, seriesById, language);
