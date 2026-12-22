import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fetchGroup, fetchPeople, fetchPersonFaces } from './peopleRequests';

// Faces asked for at a time
export const PAGE_SIZE = 60;

const NONE = Object.freeze([]);
const NO_PEOPLE = Object.freeze({ data: null, status: 'loading', code: null });
const NO_FACES = Object.freeze({ key: '', status: 'loading', code: null, person: null, total: 0, next: null, faces: NONE });

// State that can be read at once after it was written, for changes made before the server has answered.
function useBox(initial) {
  const [state, setState] = useState(initial);
  const ref = useRef(initial);
  const put = useCallback((next) => {
    ref.current = next;
    setState(next);
  }, []);
  return [state, ref, put];
}

/**
 * The people of GET /people/list, loaded at once and again when `version` goes up; the last good list stays on screen
 * meanwhile. `data` is the answer, null until the first one. `mutate(change)` changes it at once (`change(data)` answers
 * the new one) and returns a function that puts it back. An answer to a request sent before a change is dropped.
 */
export function usePeopleList(version) {
  const [state, stateRef, put] = useBox(NO_PEOPLE);
  const epochRef = useRef(0);

  const load = useCallback(async () => {
    epochRef.current += 1;
    const epoch = epochRef.current;
    put({ ...stateRef.current, status: 'loading' });
    const result = await fetchPeople();
    if (epoch !== epochRef.current) return;
    if (result.ok && Array.isArray(result.data?.people)) {
      put({ data: result.data, status: 'ready', code: null });
    } else {
      put({ ...stateRef.current, status: 'failed', code: result.code ?? null });
    }
  }, [put, stateRef]);

  useEffect(() => {
    load();
    return () => { epochRef.current += 1; };
  }, [load, version]);

  const mutate = useCallback((change) => {
    const before = stateRef.current;
    if (!before.data) return () => {};
    epochRef.current += 1;
    put({ ...before, status: 'ready', data: change(before.data) });
    return () => put(before);
  }, [put, stateRef]);

  return { ...state, reload: load, mutate };
}

/**
 * The faces of one person in one state (all, confirmed, auto, maybe), 60 at a time. Loaded again when `version` goes
 * up, then as many as are shown, replacing the grid without clearing it. `person` is the row the answer names, `total`
 * the faces in this state. `loadMore()` asks for the next page (`more`: idle, loading or failed). `mutate(change)`
 * changes { faces, total, person } at once and returns a function that puts it back.
 */
export function usePersonFaces(personId, tab, version) {
  const [state, stateRef, put] = useBox(NO_FACES);
  const [more, setMore] = useState('idle');
  const epochRef = useRef(0); // goes up with every load and change, so that answers in flight are dropped
  const askingRef = useRef(false);
  const key = `${personId}|${tab}`;

  const load = useCallback(async () => {
    epochRef.current += 1;
    const epoch = epochRef.current;
    askingRef.current = false;
    setMore('idle');
    const same = stateRef.current.key === key;
    const wanted = same ? Math.max(stateRef.current.faces.length, PAGE_SIZE) : PAGE_SIZE;
    put(same ? { ...stateRef.current, status: 'loading' } : { ...NO_FACES, key });
    const known = new Set();
    const found = [];
    let offset = 0;
    for (;;) {
      const result = await fetchPersonFaces(personId, tab, offset, PAGE_SIZE);
      if (epoch !== epochRef.current) return;
      const faces = Array.isArray(result.data?.faces) ? result.data.faces : null;
      if (!result.ok || !faces) {
        put({ ...stateRef.current, status: 'failed', code: result.code ?? null });
        return;
      }
      for (const face of faces) {
        if (!known.has(face.id)) {
          known.add(face.id);
          found.push(face);
        }
      }
      const next = Number.isInteger(result.data.next_offset) ? result.data.next_offset : null;
      if (next === null || faces.length === 0 || found.length >= wanted) {
        put({ key, status: 'ready', code: null, person: result.data.person ?? null, total: Number(result.data.total) || 0, next, faces: found });
        return;
      }
      offset = next;
    }
  }, [personId, tab, key, put, stateRef]);

  useEffect(() => {
    load();
    return () => { epochRef.current += 1; };
  }, [load, version]);

  const loadMore = useCallback(async () => {
    const offset = stateRef.current.next;
    if (offset === null || askingRef.current) return;
    askingRef.current = true;
    const epoch = epochRef.current;
    setMore('loading');
    const result = await fetchPersonFaces(personId, tab, offset, PAGE_SIZE);
    if (epoch !== epochRef.current) return;
    askingRef.current = false;
    const faces = Array.isArray(result.data?.faces) ? result.data.faces : null;
    if (!result.ok || !faces) {
      setMore('failed');
      return;
    }
    const current = stateRef.current;
    const known = new Set(current.faces.map((face) => face.id));
    put({
      ...current,
      total: Number(result.data.total) || 0,
      next: Number.isInteger(result.data.next_offset) ? result.data.next_offset : null,
      faces: [...current.faces, ...faces.filter((face) => !known.has(face.id))],
    });
    setMore('idle');
  }, [personId, tab, put, stateRef]);

  const mutate = useCallback((change) => {
    const before = stateRef.current;
    if (before.key !== key) return () => {};
    epochRef.current += 1;
    askingRef.current = false;
    setMore('idle');
    put({ ...before, status: 'ready', ...change(before) });
    return () => {
      if (stateRef.current.key === before.key) put(before);
    };
  }, [key, put, stateRef]);

  // What was loaded for another tab is not shown
  const current = state.key === key ? state : NO_FACES;
  return { ...current, more, reload: load, loadMore, mutate };
}

const NO_PAGES = Object.freeze({ loaded: false, status: 'loading', code: null, total: 0, next: null, items: NONE });

/**
 * A list the server gives 60 at a time: `fetchPage(offset, limit)` answers { total, next_offset, [field] }, and `idOf`
 * names an entry. Loaded again when `version` goes up, then as many as are shown, replacing them without clearing.
 * `loaded` once there has been an answer. `loadMore()` asks for the next page (`more`: idle, loading or failed).
 * `remove(ids)` takes entries out at once and returns a function that puts them back where they were. `fetchPage`,
 * `idOf` and `field` must not change.
 */
export function usePeoplePages(fetchPage, field, idOf, version) {
  const [state, stateRef, put] = useBox(NO_PAGES);
  const [more, setMore] = useState('idle');
  const epochRef = useRef(0); // goes up with every load and change, so that answers in flight are dropped
  const askingRef = useRef(false);

  const load = useCallback(async () => {
    epochRef.current += 1;
    const epoch = epochRef.current;
    askingRef.current = false;
    setMore('idle');
    const wanted = Math.max(stateRef.current.items.length, PAGE_SIZE);
    put({ ...stateRef.current, status: 'loading' });
    const known = new Set();
    const found = [];
    let offset = 0;
    for (;;) {
      const result = await fetchPage(offset, PAGE_SIZE);
      if (epoch !== epochRef.current) return;
      const entries = Array.isArray(result.data?.[field]) ? result.data[field] : null;
      if (!result.ok || !entries) {
        put({ ...stateRef.current, status: 'failed', code: result.code ?? null });
        return;
      }
      for (const entry of entries) {
        if (!known.has(idOf(entry))) {
          known.add(idOf(entry));
          found.push(entry);
        }
      }
      const next = Number.isInteger(result.data.next_offset) ? result.data.next_offset : null;
      if (next === null || entries.length === 0 || found.length >= wanted) {
        put({ loaded: true, status: 'ready', code: null, total: Number(result.data.total) || 0, next, items: found });
        return;
      }
      offset = next;
    }
  }, [fetchPage, field, idOf, put, stateRef]);

  useEffect(() => {
    load();
    return () => { epochRef.current += 1; };
  }, [load, version]);

  const loadMore = useCallback(async () => {
    const offset = stateRef.current.next;
    if (offset === null || askingRef.current) return;
    askingRef.current = true;
    const epoch = epochRef.current;
    setMore('loading');
    const result = await fetchPage(offset, PAGE_SIZE);
    if (epoch !== epochRef.current) return;
    askingRef.current = false;
    const entries = Array.isArray(result.data?.[field]) ? result.data[field] : null;
    if (!result.ok || !entries) {
      setMore('failed');
      return;
    }
    const current = stateRef.current;
    const known = new Set(current.items.map(idOf));
    put({
      ...current,
      total: Number(result.data.total) || 0,
      next: Number.isInteger(result.data.next_offset) ? result.data.next_offset : null,
      items: [...current.items, ...entries.filter((entry) => !known.has(idOf(entry)))],
    });
    setMore('idle');
  }, [fetchPage, field, idOf, put, stateRef]);

  const remove = useCallback((ids) => {
    const before = stateRef.current;
    const gone = new Set(ids);
    const taken = before.items.map((entry, index) => [index, entry]).filter(([, entry]) => gone.has(idOf(entry)));
    if (taken.length === 0) return () => {};
    epochRef.current += 1;
    askingRef.current = false;
    setMore('idle');
    put({
      ...before,
      status: 'ready',
      total: Math.max(0, before.total - taken.length),
      items: before.items.filter((entry) => !gone.has(idOf(entry))),
    });
    return () => {
      const now = stateRef.current;
      const items = [...now.items];
      const present = new Set(items.map(idOf));
      let back = 0;
      for (const [index, entry] of taken) {
        if (present.has(idOf(entry))) continue;
        items.splice(index, 0, entry);
        back += 1;
      }
      put({ ...now, total: now.total + back, items });
    };
  }, [idOf, put, stateRef]);

  return { ...state, more, reload: load, loadMore, remove };
}

/**
 * The faces of single groups (GET /people/groups/{id}), kept so that the next one is there at once. `peek(id)`: the faces
 * last seen, or null. `load(id, stamp)`: a promise of { ok: true, faces } or of the refusal; asks again only when `stamp`
 * differs from the one the faces were asked with.
 */
export function useGroupCache() {
  const heldRef = useRef(new Map());
  return useMemo(() => ({
    peek: (id) => heldRef.current.get(id)?.faces ?? null,
    load: (id, stamp) => {
      const held = heldRef.current.get(id);
      if (held && held.stamp === stamp) return held.promise;
      const entry = { stamp, faces: held?.faces ?? null };
      entry.promise = fetchGroup(id).then((result) => {
        const faces = Array.isArray(result.data?.faces) ? result.data.faces : null;
        if (result.ok && faces) {
          entry.faces = faces;
          return { ok: true, faces };
        }
        // Not kept: the next one to ask gets another try
        if (heldRef.current.get(id) === entry) heldRef.current.delete(id);
        return result.ok ? { ok: false, status: 0, code: null, message: '' } : result;
      });
      heldRef.current.set(id, entry);
      return entry.promise;
    },
  }), []);
}
