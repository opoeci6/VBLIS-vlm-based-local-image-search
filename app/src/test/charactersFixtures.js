import { vi } from 'vitest';

// A fake backend for the Characters window tests. A handler per "METHOD /path" answers (a missing handler is an
// error, so a test notices a request it did not expect); every request is recorded in `calls`. The defaults answer
// GET /characters/list with `backend.list` and GET /characters/unknown with `backend.unknown`.

export const API = 'http://127.0.0.1:8000';

export const respond = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(),
  json: async () => body,
});

export const failure = (status, code, detail = 'refused') => respond({ detail, code }, status);

export const makeCharacter = (id, over = {}) => ({
  id,
  en: id,
  zh: null,
  name: null,
  own: false,
  count: 1,
  preview: { path: `/pictures/${id}.jpg`, media_type: 'image', timestamp_seconds: null },
  series: [],
  names: [],
  mine: [],
  series_text: null,
  examples: null,
  needed: null,
  ...over,
});

export const makeOwn = (id, name, over = {}) => makeCharacter(id, {
  en: null, own: true, name, examples: 7, needed: 5, ...over,
});

export const makeList = (characters, { series = [], all_series = [], available = true } = {}) => ({
  available, characters, series, all_series,
});

export const makeGroup = (id, count, paths = []) => ({
  id, count, pictures: (paths.length > 0 ? paths : [`/unknown/${id}-a.jpg`]).map((path) => ({ path, media_type: 'image' })),
});

export const makeUnknown = (groups, { pictures, grouped, hidden = 0 } = {}) => ({
  pictures: pictures ?? groups.reduce((total, group) => total + group.count, 0),
  grouped: grouped ?? groups.reduce((total, group) => total + group.count, 0),
  hidden,
  groups,
});

// A picture as GET /characters/{id}/pictures answers it (the shape of a search result)
export const makePicture = (path, over = {}) => ({
  id: path, path, media_type: 'image', timestamp_seconds: null, name: path.split('/').pop(), size: 1000, place: null,
  characters: [], score: null, score_kind: 'none', ...over,
});

// The answer of that route for `pictures` (all of them, the cover first): the page at `offset`. `count` is the
// character's files, which may be more than `pictures`.
export const picturesPage = (pictures, offset, limit, count = pictures.length) => {
  const results = pictures.slice(offset, offset + limit);
  return {
    available: true, id: 'x', count, offset, next_offset: offset + limit < count ? offset + limit : null, results,
  };
};

// A character as a picture of "May show more characters" names it
export const makeNamed = (id, en, zh = null, over = {}) => ({ id, en, zh, name: null, own: false, source: 'auto', ...over });

// A picture of GET /characters/more: named `characters`, and `maybe` suggestions (the key is absent without any)
export const makeMorePicture = (path, { characters = [makeNamed('d:1', 'Midori', '才羽绿')], maybe = [], ...over } = {}) => (
  makePicture(path, { media_type: 'image', characters, ...(maybe.length > 0 ? { maybe } : {}), ...over })
);

// The answer of that route; `count` is the pictures listed in all, which may be more than `pictures`
export const makeMore = (pictures, { count, dismissed = 0 } = {}) => ({ count: count ?? pictures.length, dismissed, pictures });

// A picture of GET /characters/refused: its names, and the characters marked "not this" (en, zh, name, own, id)
export const makeRefusedPicture = (path, refused, { characters = [], ...over } = {}) => (
  makePicture(path, { media_type: 'image', characters, refused, ...over })
);

// The answer of GET /characters/more/settled and /characters/refused (all their pictures, which the routes page through)
export const makeMarked = (pictures, { count } = {}) => ({ count: count ?? pictures.length, pictures });

export const installCharactersBackend = ({ list = makeList([]), unknown = makeUnknown([]) } = {}) => {
  const backend = {
    list,
    unknown,
    // The answer of GET /characters/more (all its pictures, which the route pages through), when a test sets it
    more: null,
    // The answers of GET /characters/more/settled and GET /characters/refused, likewise (empty unless a test sets them)
    settled: makeMarked([]),
    refused: makeMarked([]),
    // The pictures of a character by id, cover first, for GET /characters/{id}/pictures. A character without an entry
    // has one picture: its preview.
    pictures: {},
    counts: {},
    suggestions: [],
    calls: [],
    handlers: {},
    // The requests of one kind, as { method, path, body }.
    of: (method, path) => backend.calls.filter((call) => call.method === method && call.path === path),
    on: (key, handler) => { backend.handlers[key] = handler; },
  };
  backend.fetch = vi.fn(async (url, init) => {
    const method = init?.method ?? 'GET';
    const path = String(url).slice(API.length);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    backend.calls.push({ method, path, body });
    const key = `${method} ${path}`;
    if (backend.handlers[key]) return backend.handlers[key](body);
    if (key === 'GET /characters/list') return respond(backend.list);
    if (key === 'GET /characters/unknown') return respond(backend.unknown);
    const page = /^\/characters\/more\?offset=(\d+)&limit=(\d+)$/.exec(path);
    if (method === 'GET' && page && backend.more) {
      const start = Number(page[1]);
      return respond({ ...backend.more, pictures: backend.more.pictures.slice(start, start + Number(page[2])) });
    }
    const marked = /^\/characters\/(more\/settled|refused)\?offset=(\d+)&limit=(\d+)$/.exec(path);
    if (method === 'GET' && marked) {
      const answer = marked[1] === 'refused' ? backend.refused : backend.settled;
      const start = Number(marked[2]);
      return respond({ ...answer, pictures: answer.pictures.slice(start, start + Number(marked[3])) });
    }
    // The suggestions of the "Who is this?" picker: none unless a test says so
    if (path.startsWith('/characters/suggest')) return respond({ suggestions: backend.suggestions });
    const pictures = /^\/characters\/([^/?]+)\/pictures\?offset=(\d+)&limit=(\d+)$/.exec(path);
    if (method === 'GET' && pictures) {
      const id = decodeURIComponent(pictures[1]);
      const character = backend.list.characters.find((entry) => entry.id === id);
      const all = backend.pictures[id] ?? (character?.preview ? [makePicture(character.preview.path)] : []);
      const count = backend.counts[id] ?? all.length;
      return respond({ ...picturesPage(all, Number(pictures[2]), Number(pictures[3]), count), id });
    }
    throw new Error(`unexpected request ${key}`);
  });
  vi.stubGlobal('fetch', backend.fetch);
  return backend;
};

// A promise to resolve by hand, to hold an answer back
export const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
