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

export const installCharactersBackend = ({ list = makeList([]), unknown = makeUnknown([]) } = {}) => {
  const backend = {
    list,
    unknown,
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
    // The suggestions of the "Who is this?" picker: none unless a test says so
    if (path.startsWith('/characters/suggest')) return respond({ suggestions: backend.suggestions });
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
