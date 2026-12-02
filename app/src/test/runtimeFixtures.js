import { vi } from 'vitest';

// A runtime state as the main process sends it (schema 1), with sizes like the real packs.
export const makeRuntimeState = (overrides = {}) => ({
  schema: 1,
  phase: 'needs-setup',
  variant: null,
  target: null,
  backendRunning: false,
  recommended: {
    variant: 'cuda',
    reason: 'nvidia_ok',
    gpus: [{ name: 'NVIDIA GeForce RTX 3060 Laptop GPU', vendor: 'nvidia', driver: '617.14', computeCapability: '8.6' }],
  },
  variants: {
    cuda: { engine: 'torch', downloadBytes: 1996488704, unpackedBytes: 5368709120, installed: false },
    cpu: { engine: 'torch', downloadBytes: 236978176, unpackedBytes: 838860800, installed: false },
    dml: { engine: 'onnx', downloadBytes: 157286400, unpackedBytes: 524288000, installed: false },
  },
  progress: null,
  error: null,
  exit: null,
  missingParts: null,
  downloadSource: { kind: 'github', url: null, baseUrl: 'https://github.com/example/releases/download/v0.8.0' },
  releasePage: 'https://github.com/example/releases/tag/v0.8.0',
  diskFreeBytes: 50 * 1024 ** 3,
  installedPacksBytes: 0,
  ...overrides,
});

// window.electronAPI.runtime with every method a spy. `emit(state)` pushes a state like the main process does;
// `listeners` shows who is subscribed. getState answers `initial`.
export const makeRuntimeApi = (initial = makeRuntimeState()) => {
  const listeners = new Set();
  const api = {
    getState: vi.fn(() => Promise.resolve(initial)),
    install: vi.fn(() => Promise.resolve()),
    cancel: vi.fn(() => Promise.resolve()),
    retry: vi.fn(() => Promise.resolve()),
    useLocalFiles: vi.fn(() => Promise.resolve()),
    repair: vi.fn(() => Promise.resolve()),
    switchVariant: vi.fn(() => Promise.resolve()),
    removeUnused: vi.fn(() => Promise.resolve()),
    restartBackend: vi.fn(() => Promise.resolve()),
    openLogFolder: vi.fn(() => Promise.resolve()),
    openDownloadPage: vi.fn(() => Promise.resolve()),
    copyLinks: vi.fn(() => Promise.resolve({ success: true })),
    getDownloadSource: vi.fn(() => Promise.resolve(initial.downloadSource)),
    setDownloadSource: vi.fn(() => Promise.resolve({ success: true })),
    onState: vi.fn((callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    }),
  };
  const emit = (state) => { listeners.forEach((callback) => callback(state)); };
  return { api, emit, listeners };
};

// Installs the API on window.electronAPI (with the window buttons, like the real preload). Returns the helpers.
export const installRuntimeApi = (initial) => {
  // The theme preferences read the colour scheme; jsdom has no matchMedia.
  window.matchMedia ??= () => ({ matches: false });
  const helpers = makeRuntimeApi(initial);
  window.electronAPI = {
    minimize: vi.fn(),
    maximize: vi.fn(),
    close: vi.fn(),
    runtime: helpers.api,
  };
  return helpers;
};
