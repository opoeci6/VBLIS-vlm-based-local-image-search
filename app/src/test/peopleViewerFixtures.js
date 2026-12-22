import { act, fireEvent } from '@testing-library/react';

// A fake backend for the People tests of the full-size view, and the layout of a photo, which jsdom does not do.
// The backend keeps the faces of each photo and the people, changes them like the routes under /people, and can undo
// each change. No photos: paths and names are made up.

export const ANNA = { id: `p:${'a'.repeat(32)}`, name: 'Anna' };
export const BEN = { id: `p:${'b'.repeat(32)}`, name: 'Ben' };

export const reply = (body, status = 200) => ({
  ok: status >= 200 && status < 300, status, headers: new Headers(), json: async () => JSON.parse(JSON.stringify(body)),
});

export const makeFace = (id, box, over = {}) => ({
  id, box, clear: true, person: null, source: null, maybe: [], hidden: false, ...over,
});

// The faces of one made-up photo, from left to right: Anna (found by VBLIS), an unnamed clear one with a guess, an
// unclear one and a hidden one.
export const SAMPLE_FACES = () => [
  makeFace('f-anna', [0.1, 0.2, 0.1, 0.15], { person: ANNA, source: 'auto' }),
  makeFace('f-who', [0.35, 0.2, 0.1, 0.15], { maybe: [BEN] }),
  makeFace('f-blur', [0.6, 0.2, 0.05, 0.08], { clear: false }),
  makeFace('f-hidden', [0.8, 0.2, 0.1, 0.15], { hidden: true }),
];

/**
 * `photos`: { path: faces }; `people`: [{ id, name, photos }]; `viewer`: answers like to a viewer (named faces only).
 * A handler per "METHOD /path" in `handlers` answers instead; `calls` records every request.
 */
export const makeViewerBackend = ({ photos = {}, people = [{ ...ANNA, photos: 3 }, { ...BEN, photos: 1 }], viewer = false } = {}) => {
  let tokens = 0;
  let created = 0;
  const undone = new Map();
  const backend = {
    photos,
    people,
    calls: [],
    handlers: {},
    of: (method, path) => backend.calls.filter((call) => call.method === method && call.path === path),
    // The POSTs to /people/*, as [path, body]
    posts: () => backend.calls.filter((call) => call.method === 'POST' && call.path.startsWith('/people/'))
      .map((call) => [call.path, call.body]),
  };

  const change = (faceIds, edit) => {
    tokens += 1;
    const token = `undo-${tokens}`;
    undone.set(token, JSON.stringify({ photos: backend.photos, people: backend.people }));
    for (const faces of Object.values(backend.photos)) {
      for (const face of faces) {
        if (faceIds.includes(face.id)) Object.assign(face, edit);
      }
    }
    return token;
  };
  const named = (person) => ({ person: { id: person.id, name: person.name }, source: 'you', maybe: [], hidden: false });

  const routes = {
    'GET /people/in-photo': ({ query }) => {
      const faces = backend.photos[query.get('path')] ?? [];
      return reply({
        faces: viewer
          ? faces.filter((face) => face.person && !face.hidden).map(({ maybe: _maybe, hidden: _hidden, ...face }) => face)
          : faces,
      });
    },
    'GET /people/list': () => reply({ people: backend.people, groups: 0, questions: 0 }),
    'POST /people/assign': ({ body }) => {
      let person = backend.people.find((entry) => (body.person_id ? entry.id === body.person_id : entry.name === body.name));
      const isNew = !person;
      if (!person) {
        created += 1;
        person = { id: `p:${String(created).padStart(32, '0')}`, name: body.name, photos: 1 };
      }
      const token = change(body.face_ids, named(person));
      if (isNew) backend.people = [...backend.people, person];
      return reply({ person, created: isNew, undo: token });
    },
    'POST /people/refuse': ({ body }) => reply({ undo: change(body.face_ids, { person: null, source: null }) }),
    'POST /people/hide': ({ body }) => reply({ undo: change(body.face_ids, { person: null, source: null, hidden: true }) }),
    'POST /people/unhide': ({ body }) => reply({ undo: change(body.face_ids, { hidden: false }) }),
    'POST /people/undo': ({ body }) => {
      const before = undone.get(body.undo);
      if (!before) return reply({ detail: 'unknown', code: 'not_found' }, 404);
      undone.delete(body.undo);
      Object.assign(backend, JSON.parse(before));
      return reply({ ok: true });
    },
  };

  // For vi.stubGlobal('fetch', ...); null for a request that is not about people, so a test can answer it itself
  backend.answer = (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    if (!pathname.startsWith('/people/')) return null;
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(init.body) : null;
    backend.calls.push({ method, path: pathname, query: searchParams, body });
    const key = `${method} ${pathname}`;
    const handler = backend.handlers[key] ?? routes[key];
    if (!handler) throw new Error(`unexpected request ${key}`);
    return handler({ body, query: searchParams });
  };
  return backend;
};

/**
 * Lays out the <img> of the full-size view: `box` is where the element is (offsetLeft, ...), `natural` the size of
 * its picture. Change the returned object and call `load()` for another size, or `loading()` for a picture that is
 * not there yet.
 */
export const layOut = (img, { box, natural }) => {
  const layout = { box: { ...box }, natural: { ...natural }, complete: true };
  const properties = {
    offsetLeft: () => layout.box.left,
    offsetTop: () => layout.box.top,
    offsetWidth: () => layout.box.width,
    offsetHeight: () => layout.box.height,
    naturalWidth: () => (layout.complete ? layout.natural.width : 0),
    naturalHeight: () => (layout.complete ? layout.natural.height : 0),
    complete: () => layout.complete,
  };
  for (const [name, get] of Object.entries(properties)) Object.defineProperty(img, name, { configurable: true, get });
  layout.load = () => {
    layout.complete = true;
    act(() => { fireEvent.load(img); });
  };
  layout.loading = () => { layout.complete = false; };
  layout.load();
  return layout;
};
