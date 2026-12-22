import { vi } from 'vitest';
import { API, MIB, respond } from './animeCharactersFixtures';

// A fake backend for the "People in photos" tests: GET /people/status answers `backend.status`, and each action of
// the settings section changes that status and answers it, as the routes under /people do. A handler per
// "METHOD /path" in `handlers` takes over (or adds a route); any other request is an error, so a test notices one
// it did not expect. Every request is recorded in `calls`. Made-up numbers only.

export { API, MIB, respond };

const DEFAULT_ASSETS = {
  state: 'ready', size_bytes: 37 * MIB, current_bytes: 0, total_bytes: 0, speed: 0, eta: 0, error: null, error_detail: '',
};
const DEFAULT_SCAN = { total: 0, done: 0, failed: 0, pending: 0, state: 'idle', reachable: true };

// A status as GET /people/status answers it; `assets` and `scan` are merged into their defaults.
export const makePeopleStatus = ({ assets, scan, ...rest } = {}) => ({
  available: true,
  enabled: true,
  ready: true,
  assets: { ...DEFAULT_ASSETS, ...assets },
  scan: { ...DEFAULT_SCAN, ...scan },
  people: 0,
  faces: 0,
  photos_with_faces: 0,
  groups: 0,
  questions: 0,
  hidden: 0,
  problem: null,
  ...rest,
});

// The status of a feature that was never turned on, with the files not downloaded.
export const PEOPLE_OFF = () => makePeopleStatus({ enabled: false, ready: false, assets: { state: 'absent' } });

// What each action does to the status.
const ACTIONS = {
  'POST /people/enabled': (status, { enabled }) => {
    if (!enabled) return { ...status, enabled: false, ready: false };
    if (status.assets.state === 'ready') return { ...status, enabled: true, ready: true };
    return { ...status, enabled: true, assets: { ...status.assets, state: 'downloading', total_bytes: status.assets.size_bytes } };
  },
  'POST /people/download': (status) => ({
    ...status, assets: { ...status.assets, state: 'downloading', total_bytes: status.assets.size_bytes, error: null },
  }),
  'POST /people/download/cancel': (status) => ({
    ...status, assets: { ...status.assets, state: 'absent', error: 'cancelled' },
  }),
  'POST /people/scan': (status) => ({ ...status, scan: { ...status.scan, state: 'queued' } }),
  'POST /people/delete-all': () => PEOPLE_OFF(),
};

export const installPeopleBackend = (initial) => {
  const backend = {
    status: initial,
    calls: [],
    handlers: {},
    // The requests of one kind, as { method, path, body }.
    of: (method, path) => backend.calls.filter((call) => call.method === method && call.path === path),
    gets: () => backend.of('GET', '/people/status'),
  };
  backend.fetch = vi.fn(async (url, init) => {
    const method = init?.method ?? 'GET';
    const path = String(url).slice(API.length);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    backend.calls.push({ method, path, body });
    const key = `${method} ${path}`;
    if (backend.handlers[key]) return backend.handlers[key](body);
    if (key === 'GET /people/status') return respond(backend.status);
    if (ACTIONS[key]) {
      backend.status = ACTIONS[key](backend.status, body);
      return respond(backend.status);
    }
    throw new Error(`unexpected request ${key}`);
  });
  vi.stubGlobal('fetch', backend.fetch);
  return backend;
};
