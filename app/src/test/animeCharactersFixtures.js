import { vi } from 'vitest';

// A fake backend for the "Anime characters" tests: GET /characters/status answers `state.status`, and a handler
// per "METHOD /path" answers anything else (a missing handler is an error, so a test notices a request it did
// not expect). Every request is recorded in `calls`.

export const API = 'http://127.0.0.1:8000';

export const MIB = 1024 * 1024;

const DEFAULT_ASSETS = {
  state: 'ready', size_bytes: 224 * MIB, current_bytes: 0, total_bytes: 0, speed: 0, eta: 0, error: null, error_detail: '',
};
const DEFAULT_TAGGING = { total: 0, done: 0, failed: 0, pending: 0, state: 'idle' };

// A status as GET /characters/status answers it; `assets` and `tagging` are merged into their defaults.
export const makeStatus = ({ assets, tagging, ...rest } = {}) => ({
  enabled: true,
  ready: true,
  assets: { ...DEFAULT_ASSETS, ...assets },
  tagging: { ...DEFAULT_TAGGING, ...tagging },
  characters: 0,
  tagged_files: 0,
  own: [],
  names: {},
  names_of: [],
  problem: null,
  ...rest,
});

export const respond = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(),
  json: async () => body,
});

// The status of a feature that was never turned on, with the files not downloaded.
export const OFF = () => makeStatus({ enabled: false, ready: false, assets: { state: 'absent' } });

export const installBackend = (initial) => {
  const backend = {
    status: initial,
    calls: [],
    handlers: {},
    // The requests of one kind, as { method, path, body }.
    of: (method, path) => backend.calls.filter((call) => call.method === method && call.path === path),
    gets: () => backend.of('GET', '/characters/status'),
  };
  backend.fetch = vi.fn(async (url, init) => {
    const method = init?.method ?? 'GET';
    const path = String(url).slice(API.length);
    const body = init?.body ? JSON.parse(init.body) : undefined;
    backend.calls.push({ method, path, body });
    const key = `${method} ${path}`;
    if (backend.handlers[key]) return backend.handlers[key](body);
    if (key === 'GET /characters/status') return respond(backend.status);
    throw new Error(`unexpected request ${key}`);
  });
  vi.stubGlobal('fetch', backend.fetch);
  return backend;
};
