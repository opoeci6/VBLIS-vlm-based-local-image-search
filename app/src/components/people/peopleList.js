// Pure helpers of the People window: search, sorting and the changes made to the list before the server has
// answered. A person of GET /people/list: { id, name, photos, cover, confirmed, auto, maybe }; a viewer's has no
// counts by source.

export const SORTS = ['photos', 'name'];
export const DEFAULT_SORT = 'photos';
// SearchFilters.people: at most this many in one search
export const MAX_PEOPLE = 10;
export const MAX_NAME_LENGTH = 80;

// Which count of a person a face of each source is in
const COUNT_OF_SOURCE = { you: 'confirmed', auto: 'auto', maybe: 'maybe' };

// Compares names the way a person types them: width, case, spaces and the accents of Latin letters do not count.
// Only the accents: the marks of Japanese kana make another letter and stay.
export const foldName = (text) => String(text ?? '')
  .normalize('NFKD')
  .replace(/[\u0300-\u036f]/g, '')
  .normalize('NFKC')
  .toLowerCase()
  .replace(/[\s_·・-]+/g, '');

// A name as the server compares it: width and case do not make another person.
const nameKey = (text) => String(text ?? '').normalize('NFKC').trim().toLowerCase();
export const sameName = (a, b) => nameKey(a) === nameKey(b);

// A search result for a photo known only by its path, for the full-size view
export const pictureOfPath = (path) => ({
  id: path,
  path,
  media_type: 'image',
  timestamp_seconds: null,
  name: String(path).split(/[\\/]/).pop(),
  score: null,
  score_kind: 'none',
});

export function filterPeople(people, find) {
  const needle = foldName(find);
  return needle ? people.filter((person) => foldName(person.name).includes(needle)) : people;
}

export function sortPeople(people, sort, language) {
  const byName = (a, b) => String(a.name).localeCompare(String(b.name), language, { sensitivity: 'base', numeric: true });
  return [...people].sort(sort === 'name' ? byName : (a, b) => (b.photos - a.photos) || byName(a, b));
}

export const patchPerson = (people, id, change) => people.map((person) => (
  person.id === id ? { ...person, ...change(person) } : person
));

// The counts of a person after `faces` (with their `source`) left them, or moved to `to`. A viewer's row has no
// counts and stays as it is. The number of photos is left to the server: two faces can be in one photo.
export function moveCounts(person, faces, to) {
  if (typeof person.confirmed !== 'number') return {};
  const counts = { confirmed: person.confirmed, auto: person.auto ?? 0, maybe: person.maybe ?? 0 };
  for (const face of faces) {
    const from = COUNT_OF_SOURCE[face.source];
    if (from) counts[from] = Math.max(0, counts[from] - 1);
    if (to) counts[COUNT_OF_SOURCE[to]] += 1;
  }
  return counts;
}

// The list after `source` was merged into `into`
export function mergePeople(people, source, into) {
  const sum = (kept, key) => (typeof kept[key] === 'number' ? { [key]: kept[key] + (source[key] ?? 0) } : {});
  return patchPerson(people.filter((person) => person.id !== source.id), into.id, (kept) => ({
    ...sum(kept, 'photos'),
    ...sum(kept, 'confirmed'),
    ...sum(kept, 'auto'),
    ...sum(kept, 'maybe'),
    cover: kept.cover ?? source.cover ?? null,
  }));
}
