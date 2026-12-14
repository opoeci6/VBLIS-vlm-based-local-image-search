import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from './App';
import { SessionContext } from './session/sessionContext';
import { NOTIFIED_STORAGE_KEY, SCHEDULE_STORAGE_KEY } from './hooks/useAppUpdates';

// The terminal-theme logo needs canvas, which jsdom lacks.
vi.mock('./components/common/AsciiLogo', () => ({ AsciiLogo: () => 'ascii-logo-stub' }));

// App updates against the whole App: the Windows app's bridge is a fake window.electronAPI.updates, a server owner's
// answer comes from a fake GET /app/updates.

const status = {
  is_indexing: false, percent: 0, progress: '0/0', total_files: 0, indexed_files: 0, current_file: '', errors: 0,
  failed_files: [], last_task_id: 0, is_downloading: false, download_total_bytes: 0, download_current_bytes: 0,
  download_speed: 0, download_eta: 0, download_error: null, cancel_download: false, is_loading_model: false,
  discovered_video_count: 0, indexed_video_frames: 0, is_rebuilding_video_thumbnails: false, rebuilt_video_frames: 0,
  total_video_frames_to_rebuild: 0,
};
const modelsPayload = { active_model: 'org/model-a', models: [{ id: 'org/model-a', downloaded: true }] };
const gpuPayload = {
  use_gpu: false, cuda_available: false, device: 'cpu', batch_size: 0, effective_batch_size: 16, precision_mode: 'auto',
  active_precision: 'fp32', fp16_supported: false, gpu_name: '',
};
const queuePayload = {
  active_task: null, pending_tasks: [], history: [], worker_state: 'running', pending_count: 0, history_count: 0,
  model_mismatch: null, active_model: 'org/model-a',
};
const json = (body) => ({ ok: true, json: async () => JSON.parse(JSON.stringify(body)) });

const LATEST = { version: '0.10.2', publishedAt: '2026-12-20T10:00:00Z', installerBytes: 1000, packsBytes: 0 };
const makeState = (overrides = {}) => ({
  version: '0.10.1', kind: 'installer', phase: 'idle', latest: null, progress: null, error: null, checkedAt: null, ...overrides
});

const installBridge = (initial = makeState()) => {
  const listeners = new Set();
  const api = {
    getState: vi.fn(() => Promise.resolve(initial)),
    check: vi.fn(() => Promise.resolve()),
    install: vi.fn(() => Promise.resolve()),
    openReleasePage: vi.fn(() => Promise.resolve()),
    onState: vi.fn((callback) => { listeners.add(callback); return () => listeners.delete(callback); }),
  };
  window.electronAPI = { updates: api };
  return { api, emit: (state) => act(() => { listeners.forEach((callback) => callback(state)); }) };
};

describe('App: updates', () => {
  let serverAnswer;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem(SCHEDULE_STORAGE_KEY, JSON.stringify('never'));
    serverAnswer = null;
    window.matchMedia = vi.fn().mockReturnValue({ matches: false });
    vi.stubGlobal('matchMedia', window.matchMedia);
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      const { pathname } = new URL(String(url));
      const method = init?.method || 'GET';
      if (pathname === '/models' && method === 'GET') return json(modelsPayload);
      if (pathname === '/status') return json(status);
      if (pathname === '/settings/gpu' && method === 'GET') return json(gpuPayload);
      if (pathname === '/queue') return json(queuePayload);
      if (pathname === '/index/folders') return json({ folders: [] });
      if (pathname === '/app/updates') return json(serverAnswer ?? { version: '0.10.1', latest: null, checked_at: null, error: null });
      return json({});
    }));
  });

  afterEach(() => {
    cleanup();
    delete window.electronAPI;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.matchMedia;
    document.documentElement.classList.remove('dark');
    document.documentElement.removeAttribute('data-theme-style');
  });

  const gear = () => document.querySelector('header button.hover\\:rotate-45');
  const toastAction = (name) => screen.queryByRole('button', { name });

  it('toasts that an update is ready, and Restart now installs it', async () => {
    const { api, emit } = installBridge();
    render(<App />);
    await screen.findByText('Ready to Search');
    await emit(makeState({ phase: 'downloading', latest: LATEST }));
    expect(screen.queryByText('VBLIS 0.10.2 is ready to install.')).toBeNull();
    await emit(makeState({ phase: 'ready', latest: LATEST }));
    expect(screen.getByText('VBLIS 0.10.2 is ready to install.')).toBeTruthy();
    fireEvent.click(toastAction('Restart now'));
    expect(api.install).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('VBLIS 0.10.2 is ready to install.')).toBeNull();
  });

  it('toasts the ready update once, not again when the state changes while it stays ready', async () => {
    const { emit } = installBridge();
    render(<App />);
    await screen.findByText('Ready to Search');
    await emit(makeState({ phase: 'ready', latest: LATEST }));
    fireEvent.click(within(screen.getByText('VBLIS 0.10.2 is ready to install.').parentElement).getByRole('button', { name: 'Close' }));
    expect(screen.queryByText('VBLIS 0.10.2 is ready to install.')).toBeNull();
    await emit(makeState({ phase: 'ready', latest: LATEST, checkedAt: '2026-12-21T10:00:00Z' }));
    expect(screen.queryByText('VBLIS 0.10.2 is ready to install.')).toBeNull();
  });

  it('does not toast an installer build that finds an update and downloads it', async () => {
    const { emit } = installBridge();
    render(<App />);
    await screen.findByText('Ready to Search');
    await emit(makeState({ phase: 'available', latest: LATEST }));
    await emit(makeState({ phase: 'downloading', latest: LATEST, progress: { bytesDone: 1, bytesTotal: 1000 } }));
    expect(screen.queryByText('VBLIS 0.10.2 is available.')).toBeNull();
    expect(localStorage.getItem(NOTIFIED_STORAGE_KEY)).toBeNull();
  });

  it('toasts an update of a portable build once per version, with What\'s new', async () => {
    const { api, emit } = installBridge(makeState({ kind: 'portable' }));
    render(<App />);
    await screen.findByText('Ready to Search');
    await emit(makeState({ kind: 'portable', phase: 'available', latest: LATEST }));
    expect(screen.getByText('VBLIS 0.10.2 is available.')).toBeTruthy();
    fireEvent.click(toastAction("What's new"));
    expect(api.openReleasePage).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(NOTIFIED_STORAGE_KEY))).toBe('0.10.2');

    // the next check finds the same version: no second toast
    await emit(makeState({ kind: 'portable', phase: 'checking', latest: LATEST }));
    await emit(makeState({ kind: 'portable', phase: 'available', latest: LATEST }));
    expect(screen.queryByText('VBLIS 0.10.2 is available.')).toBeNull();

    // a newer version is a new toast
    await emit(makeState({ kind: 'portable', phase: 'available', latest: { ...LATEST, version: '0.10.3' } }));
    expect(screen.getByText('VBLIS 0.10.3 is available.')).toBeTruthy();
  });

  it('does not toast a version a past run already announced', async () => {
    localStorage.setItem(NOTIFIED_STORAGE_KEY, JSON.stringify('0.10.2'));
    installBridge(makeState({ kind: 'dev', phase: 'available', latest: LATEST }));
    render(<App />);
    await screen.findByText('Ready to Search');
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('VBLIS 0.10.2 is available.')).toBeNull();
  });

  it('does not toast the error of a check', async () => {
    const { emit } = installBridge();
    render(<App />);
    await screen.findByText('Ready to Search');
    await emit(makeState({ phase: 'error', error: { code: 'offline' } }));
    expect(document.querySelector('.fixed.z-\\[100\\]')).toBeNull();
  });

  it('puts a dot on the gear while an update is available, and shows it in About and updates', async () => {
    const { emit } = installBridge();
    render(<App />);
    await screen.findByText('Ready to Search');
    expect(screen.queryByTestId('update-dot')).toBeNull();
    await emit(makeState({ phase: 'downloading', latest: LATEST, progress: { bytesDone: 500, bytesTotal: 1000 } }));
    expect(screen.getByTestId('update-dot')).toBeTruthy();
    expect(gear().getAttribute('aria-label')).toBe('Settings, update available');

    fireEvent.click(gear());
    fireEvent.click(screen.getByRole('tab', { name: 'About and updates' }));
    expect(screen.getByText('VBLIS 0.10.1')).toBeTruthy();
    expect(screen.getByText('Downloading VBLIS 0.10.2… 500 B of 1000 B')).toBeTruthy();

    await emit(makeState({ phase: 'idle', checkedAt: '2026-12-21T10:00:00Z' }));
    expect(screen.queryByTestId('update-dot')).toBeNull();
    expect(screen.getByText('VBLIS is up to date.')).toBeTruthy();
  });

  it('asks once whether to check, and a weekly answer checks at once', async () => {
    localStorage.removeItem(SCHEDULE_STORAGE_KEY);
    const { api } = installBridge();
    render(<App />);
    await screen.findByText('Ready to Search');
    expect(screen.getByTestId('update-prompt')).toBeTruthy();
    expect(api.check).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Check weekly' }));
    expect(screen.queryByTestId('update-prompt')).toBeNull();
    expect(api.check).toHaveBeenCalledTimes(1);
  });

  it('does not ask once the answer is saved', async () => {
    installBridge();
    render(<App />);
    await screen.findByText('Ready to Search');
    expect(screen.queryByTestId('update-prompt')).toBeNull();
  });

  it('has no updates in a plain page: no prompt, no dot, no About group', async () => {
    localStorage.removeItem(SCHEDULE_STORAGE_KEY);
    render(<App />);
    await screen.findByText('Ready to Search');
    expect(screen.queryByTestId('update-prompt')).toBeNull();
    expect(screen.queryByTestId('update-dot')).toBeNull();
  });

  describe('a server', () => {
    const networkSession = (isOwner) => ({
      mode: 'network', signedIn: true, role: isOwner ? 'owner' : 'viewer', isOwner,
      account: { id: 'x1', name: 'alice' }, permissions: { originals: true, image_search: true, places: true },
      may: () => isOwner, secure: true, caseSensitivePaths: false, readOnly: false, replica: null,
      signOut: vi.fn(), refresh: vi.fn(),
    });
    const renderAs = (isOwner) => render(<SessionContext.Provider value={networkSession(isOwner)}><App /></SessionContext.Provider>);

    it('shows the owner a dot and a toast for a newer version, and opens its release page', async () => {
      const open = vi.spyOn(window, 'open').mockImplementation(() => null);
      serverAnswer = { version: '0.10.1', latest: { version: '0.10.2', published_at: '2026-12-20T10:00:00Z', url: 'https://github.com/o/r/releases/tag/v0.10.2' }, checked_at: null, error: null };
      renderAs(true);
      expect(await screen.findByText('VBLIS 0.10.2 is available.')).toBeTruthy();
      expect(screen.getByTestId('update-dot')).toBeTruthy();
      fireEvent.click(toastAction("What's new"));
      expect(open).toHaveBeenCalledWith('https://github.com/o/r/releases/tag/v0.10.2', '_blank', 'noopener,noreferrer');
    });

    it('asks a viewer nothing and shows no dot', async () => {
      serverAnswer = { version: '0.10.1', latest: { version: '0.10.2', url: 'https://github.com/o/r' }, checked_at: null, error: null };
      localStorage.removeItem(SCHEDULE_STORAGE_KEY);
      renderAs(false);
      await screen.findByText('Ready to Search');
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
      expect(fetch.mock.calls.some(([url]) => String(url).includes('/app/updates'))).toBe(false);
      expect(screen.queryByTestId('update-dot')).toBeNull();
      expect(screen.queryByTestId('update-prompt')).toBeNull();
    });

    it('does not contact GitHub through the server without a schedule or Check now', async () => {
      renderAs(true);
      await screen.findByText('Ready to Search');
      await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes('/app/updates'))).toBe(true));
      expect(fetch.mock.calls.some(([url]) => String(url).includes('check=1'))).toBe(false);
    });
  });
});
