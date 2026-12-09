// Pure helpers for anime characters: names in the interface language and the rules of the selection. Kept free of
// React so they are easy to test.
//
// A character is { id, en, zh, name, own }. A listed one (`d:<number>`) has `en`, perhaps `zh`, and `name` when the
// user gave it a name of their own; one the user created (`s:<hex>`) has only `name`. A series is { id, en, zh }.

// The backend refuses more (SearchFilters.characters).
export const MAX_CHARACTERS = 10;

const isChinese = (language) => String(language ?? '').toLowerCase().startsWith('zh');

// The name to show: the user's own, else the one in the interface language, else the English one. '' when there
// is nothing to show (null-safe), so callers can fall back with `||`.
export function characterName(character, language) {
  if (!character) return '';
  if (character.name) return character.name;
  if (isChinese(language) && character.zh) return character.zh;
  return character.en || character.zh || '';
}

// The other name of a listed character, for a second line or a bracket ("才羽绿" -> "Midori"); '' when it would
// only repeat what characterName shows.
export function characterOtherName(character, language) {
  const shown = characterName(character, language);
  const candidates = isChinese(language) ? [character?.zh, character?.en] : [character?.en, character?.zh];
  return candidates.find(candidate => candidate && candidate !== shown) || '';
}

export function seriesName(series, language) {
  if (!series) return '';
  if (isChinese(language) && series.zh) return series.zh;
  return series.en || series.zh || '';
}

// The series of a suggestion as one line; '' when it has none.
export function seriesLine(seriesList, language) {
  return (seriesList ?? []).map(series => seriesName(series, language)).filter(Boolean).join(', ');
}

// What the selection keeps of a character: the names too, so a chip can be named without the filter options.
export function toCharacterEntry(character) {
  return {
    id: character.id,
    en: character.en ?? null,
    zh: character.zh ?? null,
    name: character.name ?? null,
    own: Boolean(character.own),
  };
}

export function isCharacterSelected(selected, id) {
  return selected.some(entry => entry.id === id);
}

// Adds a character to the selection. Returns the same array when nothing changes (already there, or full).
export function addCharacter(selected, character) {
  if (isCharacterSelected(selected, character.id) || selected.length >= MAX_CHARACTERS) return selected;
  return [...selected, toCharacterEntry(character)];
}

export function removeCharacter(selected, id) {
  return isCharacterSelected(selected, id) ? selected.filter(entry => entry.id !== id) : selected;
}

// The selection with the names as they are in `known` (every character there is), without the user's own characters that
// no longer exist. Returns the same array when nothing changes.
export function syncCharacters(selected, known) {
  const byId = new Map(known.map(character => [character.id, character]));
  let changed = false;
  const next = [];
  for (const entry of selected) {
    const character = byId.get(entry.id);
    if (!character && entry.own) {
      changed = true;
      continue;
    }
    const fresh = character ? toCharacterEntry(character) : entry;
    const same = fresh.en === entry.en && fresh.zh === entry.zh && fresh.name === entry.name && fresh.own === entry.own;
    if (!same) changed = true;
    next.push(same ? entry : fresh);
  }
  return changed ? next : selected;
}

export function toggleCharacter(selected, character) {
  return isCharacterSelected(selected, character.id)
    ? removeCharacter(selected, character.id)
    : addCharacter(selected, character);
}
