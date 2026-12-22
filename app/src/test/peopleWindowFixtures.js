import { createElement as h, useState } from 'react';
import { render } from '@testing-library/react';
import { vi } from 'vitest';
import { PeopleWindow } from '../components/people/PeopleWindow';
import { ReplicaContext } from '../session/replicaContext';
import { DESKTOP_SESSION, SessionContext } from '../session/sessionContext';

// A fake backend for the People window tests, and the window as the app uses it. The backend keeps people and their
// faces, changes them like the real one, and can undo each change. No photos: faces and pictures are made-up paths.
// A handler per "METHOD /path" (without the query) answers instead of it; every request is recorded in `calls`.

export const API = 'http://127.0.0.1:8000';

export const VIEWER = { ...DESKTOP_SESSION, mode: 'network', role: 'viewer', isOwner: false };

export const respond = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(),
  json: async () => body,
});

export const failure = (status, code, detail = 'refused', more = {}) => respond({ detail, code, ...more }, status);

// A promise to answer later: resolve(response)
export const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

export const makePicture = (path) => ({
  id: path, path, media_type: 'image', timestamp_seconds: null, name: path.split('/').pop(), size: 1000,
  score: null, score_kind: 'none',
});

export const makeFace = (id, source = 'you', path = `/pictures/${id}.jpg`) => ({ id, source, picture: makePicture(path) });

// `count` faces of one source, with ids made from `prefix`
export const makeFaces = (prefix, count, source = 'you') => (
  Array.from({ length: count }, (_, index) => makeFace(`${prefix}-${index}`, source))
);

export const makePerson = (id, name, faces = [], cover) => ({ id, name, faces, cover: cover ?? faces[0]?.id ?? null });

export const makeStatus = (over = {}) => ({
  available: true,
  enabled: true,
  ready: true,
  assets: { state: 'ready' },
  scan: { total: 0, done: 0, failed: 0, pending: 0, state: 'idle', reachable: true },
  people: 0,
  faces: 0,
  photos_with_faces: 0,
  groups: 0,
  questions: 0,
  hidden: 0,
  problem: null,
  ...over,
});

const rowOf = (person, viewer) => {
  const of = (source) => person.faces.filter((face) => face.source === source).length;
  const photos = new Set(person.faces.filter((face) => face.source !== 'maybe').map((face) => face.picture.path)).size;
  const row = { id: person.id, name: person.name, photos, cover: person.cover };
  return viewer ? row : { ...row, confirmed: of('you'), auto: of('auto'), maybe: of('maybe') };
};

const IN_STATE = {
  all: (face) => face.source !== 'maybe',
  confirmed: (face) => face.source === 'you',
  auto: (face) => face.source === 'auto',
  maybe: (face) => face.source === 'maybe',
};

// A face of a group or a hidden face, as the server names it: the id and the photo it is in
export const makeSpot = (id, sure = true, path = `/pictures/${id}.jpg`) => ({ id, sure, path });

// `count` faces of one group or hidden list; those after `sure` are not sure
export const makeSpots = (prefix, count, sure = count) => (
  Array.from({ length: count }, (_, index) => makeSpot(`${prefix}-${index}`, index < sure))
);

export const makeGroup = (id, count, sure) => ({ id, faces: makeSpots(id, count, sure) });

// "Is this also {the person}?" about a group of `count` faces
export const makeQuestion = (id, personId, count = 2) => ({ group_id: id, person_id: personId, faces: makeSpots(id, count) });

// `groups` and `questions`: the lists (makeGroup, makeQuestion), or only their number for the counts
const countOf = (entries) => (Array.isArray(entries) ? entries.length : entries);
const listOf = (entries) => (Array.isArray(entries) ? entries : []);

const pageOf = (entries, query) => {
  const offset = Number(query.get('offset'));
  const limit = Number(query.get('limit'));
  return { total: entries.length, offset, next_offset: offset + limit < entries.length ? offset + limit : null, items: entries.slice(offset, offset + limit) };
};

export const installPeopleBackend = ({
  people = [], status = makeStatus(), groups = 0, questions = 0, hidden = [], viewer = false,
} = {}) => {
  let tokens = 0;
  let created = 0;
  const history = new Map(); // undo token -> everything before the change
  const backend = {
    people,
    status,
    groups,
    questions,
    hidden,
    viewer,
    calls: [],
    handlers: {},
    // The requests of one kind, as { method, path, query, body }
    of: (method, path) => backend.calls.filter((call) => call.method === method && call.path === path),
    posts: () => backend.calls.filter((call) => call.method === 'POST'),
    on: (key, handler) => { backend.handlers[key] = handler; },
    row: (id) => rowOf(backend.people.find((person) => person.id === id), backend.viewer),
  };

  const find = (id) => backend.people.find((person) => person.id === id);

  // Keeps what there was, lets `change` work on a copy, and answers with a token that brings it back. `answer` may be
  // a function, for an answer that depends on the change.
  const changed = (change, answer = {}) => {
    const before = {
      people: backend.people, groups: backend.groups, questions: backend.questions, hidden: backend.hidden,
    };
    backend.people = before.people.map((person) => ({ ...person, faces: person.faces.map((face) => ({ ...face })) }));
    change();
    tokens += 1;
    const undo = String(tokens).padStart(32, '0');
    history.set(undo, before);
    return respond({ ...(typeof answer === 'function' ? answer() : answer), undo });
  };

  // Every face of a group or a question that is among `faceIds` leaves it; an empty one is gone
  const takeFromGroups = (faceIds) => {
    const without = (entries) => (Array.isArray(entries)
      ? entries.map((entry) => ({ ...entry, faces: entry.faces.filter((face) => !faceIds.includes(face.id)) }))
        .filter((entry) => entry.faces.length > 0)
      : entries);
    backend.groups = without(backend.groups);
    backend.questions = without(backend.questions);
  };

  const spotsOf = (faceIds) => [...listOf(backend.groups), ...listOf(backend.questions)]
    .flatMap((entry) => entry.faces)
    .filter((face) => faceIds.includes(face.id));

  const assign = (body) => {
    let person = body.person_id
      ? find(body.person_id)
      : backend.people.find((entry) => entry.name.toLowerCase() === body.name.toLowerCase());
    if (body.person_id && !person) return failure(404, 'not_found');
    const isNew = !person;
    return changed(() => {
      if (isNew) {
        created += 1;
        person = makePerson(`p:new${created}`, body.name);
        backend.people = [...backend.people, person];
      } else {
        person = find(person.id);
      }
      for (const face of person.faces) {
        if (body.face_ids.includes(face.id)) face.source = 'you';
      }
      const added = spotsOf(body.face_ids).map((face) => makeFace(face.id, 'you', face.path));
      person.faces = [...person.faces, ...added];
      person.cover ??= person.faces[0]?.id ?? null;
      takeFromGroups(body.face_ids);
    }, () => ({ person: rowOf(person), created: isNew }));
  };

  const drop = (faceIds, personId) => {
    for (const person of backend.people) {
      if (personId && person.id !== personId) continue;
      person.faces = person.faces.filter((face) => !faceIds.includes(face.id));
      if (faceIds.includes(person.cover)) person.cover = null;
    }
  };

  const post = (path, body) => {
    if (path === '/people/undo') {
      const before = history.get(body.undo);
      if (!before) return failure(404, 'not_found');
      history.delete(body.undo);
      Object.assign(backend, before);
      return respond({ ok: true });
    }
    if (path === '/people/refuse') {
      return changed(() => {
        drop(body.face_ids, body.person_id);
        backend.questions = Array.isArray(backend.questions)
          ? backend.questions.filter((question) => !(question.person_id === body.person_id
            && question.faces.some((face) => body.face_ids.includes(face.id))))
          : backend.questions;
      });
    }
    if (path === '/people/hide') {
      return changed(() => {
        const gone = spotsOf(body.face_ids);
        drop(body.face_ids);
        takeFromGroups(body.face_ids);
        backend.hidden = [...backend.hidden, ...gone.map(({ id, path: photo }) => ({ id, path: photo }))];
      });
    }
    if (path === '/people/unhide') {
      return changed(() => { backend.hidden = backend.hidden.filter((face) => !body.face_ids.includes(face.id)); });
    }
    if (path === '/people/assign') return assign(body);
    const action = /^\/people\/([^/]+)\/(rename|cover|merge|delete)$/.exec(path);
    if (!action) throw new Error(`unexpected request POST ${path}`);
    const id = decodeURIComponent(action[1]);
    if (!find(id)) return failure(404, 'not_found');
    if (action[2] === 'rename') {
      const taken = backend.people.find((person) => person.id !== id && person.name.toLowerCase() === body.name.toLowerCase());
      if (taken) return failure(409, 'duplicate_name', 'refused', { person: rowOf(taken) });
      return changed(() => { find(id).name = body.name; });
    }
    if (action[2] === 'cover') return changed(() => { find(id).cover = body.face_id; });
    if (action[2] === 'merge') {
      return changed(() => {
        const source = find(id);
        find(body.into).faces.push(...source.faces);
        backend.people = backend.people.filter((person) => person !== source);
      });
    }
    return changed(() => { backend.people = backend.people.filter((person) => person.id !== id); });
  };

  const get = (path, query) => {
    if (path === '/people/status') return respond(backend.status);
    if (path === '/people/list') {
      const list = { people: backend.people.map((person) => rowOf(person, backend.viewer)) };
      return respond(backend.viewer ? list : { ...list, groups: countOf(backend.groups), questions: countOf(backend.questions) });
    }
    if (path === '/people/groups') {
      const { items, ...page } = pageOf(listOf(backend.groups), query);
      const groups = items.map((group) => ({ id: group.id, count: group.faces.length, faces: group.faces.slice(0, 4).map((face) => face.id) }));
      return respond({ ...page, groups });
    }
    const group = /^\/people\/groups\/([^/]+)$/.exec(path);
    if (group) {
      const id = decodeURIComponent(group[1]);
      const found = listOf(backend.groups).find((entry) => entry.id === id)
        ?? listOf(backend.questions).find((entry) => entry.group_id === id);
      return found ? respond({ id, count: found.faces.length, faces: found.faces }) : failure(404, 'not_found');
    }
    if (path === '/people/questions') {
      const { items, ...page } = pageOf(listOf(backend.questions), query);
      const questions = items.map((question) => {
        const person = find(question.person_id);
        return {
          group_id: question.group_id,
          person: rowOf(person),
          count: question.faces.length,
          faces: question.faces.slice(0, 12).map((face) => face.id),
          person_faces: person.faces.slice(0, 4).map((face) => face.id),
        };
      });
      return respond({ ...page, questions });
    }
    if (path === '/people/hidden') {
      const { items, ...page } = pageOf(backend.hidden, query);
      return respond({ ...page, faces: items.map(({ id, path: photo }) => ({ id, path: photo })) });
    }
    if (path === '/people/suggest') {
      const text = (query.get('q') ?? '').toLowerCase();
      const found = backend.people.filter((person) => person.name.toLowerCase().includes(text));
      return respond({ people: found.slice(0, Number(query.get('limit'))).map((person) => rowOf(person)) });
    }
    const faces = /^\/people\/([^/]+)\/faces$/.exec(path);
    if (!faces) throw new Error(`unexpected request GET ${path}`);
    const person = find(decodeURIComponent(faces[1]));
    if (!person) return failure(404, 'not_found');
    const state = query.get('state');
    const offset = Number(query.get('offset'));
    const limit = Number(query.get('limit'));
    const all = person.faces.filter(IN_STATE[state]);
    return respond({
      person: rowOf(person, backend.viewer),
      state,
      total: all.length,
      offset,
      next_offset: offset + limit < all.length ? offset + limit : null,
      faces: all.slice(offset, offset + limit),
    });
  };

  backend.fetch = vi.fn(async (url, init) => {
    const method = init?.method ?? 'GET';
    const [path, search = ''] = String(url).slice(API.length).split('?');
    const body = init?.body ? JSON.parse(init.body) : undefined;
    const query = new URLSearchParams(search);
    backend.calls.push({ method, path, query: Object.fromEntries(query), body });
    const handler = backend.handlers[`${method} ${path}`];
    if (handler) return handler(body, query);
    return method === 'POST' ? post(path, body) : get(path, query);
  });
  vi.stubGlobal('fetch', backend.fetch);
  return backend;
};

// A People window that opens and closes like in the app. `spies` records what the window asks of the app; the toast
// last set is `spies.toast()`, and its button is used with `spies.undo()`.
function Harness({ spies, session, readOnly, ...props }) {
  const [open, setOpen] = useState(true);
  return h(
    SessionContext.Provider,
    { value: session },
    h(
      ReplicaContext.Provider,
      { value: { readOnly, replica: null } },
      h('button', { type: 'button', onClick: () => setOpen(true) }, 'reopen'),
      h(PeopleWindow, {
        ...props,
        isOpen: open,
        onClose: () => { spies.onClose(); setOpen(false); },
        onShowPeople: spies.onShowPeople,
        onOpenPicture: spies.onOpenPicture,
        setToast: spies.setToast,
        onChanged: spies.onChanged,
      })
    )
  );
}

// `strict`: in React's StrictMode, as in the development build of the app
export const renderPeopleWindow = ({ session = DESKTOP_SESSION, readOnly = false, strict = false, ...props } = {}) => {
  const spies = {
    onClose: vi.fn(), onShowPeople: vi.fn(), onOpenPicture: vi.fn(), setToast: vi.fn(), onChanged: vi.fn(),
  };
  spies.toast = () => spies.setToast.mock.calls.at(-1)?.[0];
  spies.undo = () => spies.toast().action.onClick();
  const view = render(h(Harness, { spies, session, readOnly, ...props }), { reactStrictMode: strict });
  return { ...spies, ...view };
};
