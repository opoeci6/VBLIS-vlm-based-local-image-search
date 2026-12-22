// The people the search is narrowed to: [{ id, name }]. Every function returns the same list when nothing changes.
// SearchFilters.people: at most this many in one search.
export const MAX_SELECTED_PEOPLE = 10;

const toEntry = (person) => ({ id: person.id, name: person.name });

// The list for `persons` (rows of the People window or of a result), without doubles and ids that are not known yet.
export function choosePeople(persons) {
  const byId = new Map();
  for (const person of persons) {
    if (person?.id && !byId.has(person.id)) byId.set(person.id, toEntry(person));
  }
  return [...byId.values()].slice(0, MAX_SELECTED_PEOPLE);
}

export function removeSelectedPerson(selected, id) {
  return selected.some((entry) => entry.id === id) ? selected.filter((entry) => entry.id !== id) : selected;
}

// `known`: every person there is (GET /people/list). A renamed one gets the new name, a deleted or merged one goes.
export function syncSelectedPeople(selected, known) {
  const names = new Map(known.map((person) => [person.id, person.name]));
  const next = selected
    .filter((entry) => names.has(entry.id))
    .map((entry) => (entry.name === names.get(entry.id) ? entry : { id: entry.id, name: names.get(entry.id) }));
  const same = next.length === selected.length && next.every((entry, index) => entry === selected[index]);
  return same ? selected : next;
}
