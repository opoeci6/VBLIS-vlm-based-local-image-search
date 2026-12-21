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

const NOTES = '## Highlights\n\n- **Ask first.** VBLIS asks before it updates.\n- <script>window.hacked = 1</script>';
const LATEST = { version: '0.10.2', publishedAt: '2026-12-20T10:00:00Z', installerBytes: 1000, packsBytes: 0, notes: NOTES };
const makeState = (overrides = {}) => ({
  version: '0.10.1', kind: 'installer', phase: 'idle', latest: null, progress: null, error: null, checkedAt: null, ...overrides
});

const installBridge = (initial = makeState()) => {
  const listeners = new Set();
  const api = {
    getState: vi.fn(() => Promise.resolve(initial)),
    check: vi.fn(() => Promise.resolve()),
    install: vi.fn(() => Promise.resolve()),
    download: vi.fn(() => Promise.resolve()),
    cancel: vi.fn(() => Promise.resolve()),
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

  it('toasts an update an installer build finds, once per version, and does not download it', async () => {
    const { api, emit } = installBridge();
    render(<App />);
    await screen.findByText('Ready to Search');
    await emit(makeState({ phase: 'available', latest: LATEST }));
    expect(screen.getByText('VBLIS 0.10.2 is available.')).toBeTruthy();
    expect(JSON.parse(localStorage.getItem(NOTIFIED_STORAGE_KEY))).toBe('0.10.2');
    expect(api.download).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByText('VBLIS 0.10.2 is available.').parentElement).getByRole('button', { name: 'Close' }));

    // a cancelled or failed download goes back to available: no second toast
    await emit(makeState({ phase: 'downloading', latest: LATEST, progress: { bytesDone: 1, bytesTotal: 1000 } }));
    await emit(makeState({ phase: 'available', latest: LATEST }));
    await emit(makeState({ phase: 'available', latest: LATEST, error: { code: 'download_failed' } }));
    expect(screen.queryByText('VBLIS 0.10.2 is available.')).toBeNull();
  });

  it('goes from the toast to the notes window, Update, Cancel, Update again and Restart', async () => {
    const { api, emit } = installBridge();
    render(<App />);
    await screen.findByText('Ready to Search');
    await emit(makeState({ phase: 'available', latest: LATEST }));
    expect(screen.queryByRole('dialog', { name: "What's new in VBLIS 0.10.2" })).toBeNull();

    fireEvent.click(toastAction("What's new"));
    const dialog = screen.getByRole('dialog', { name: "What's new in VBLIS 0.10.2" });
    expect(within(dialog).getByRole('region', { name: 'Release notes' }).textContent).toContain('VBLIS asks before it updates.');
    expect(api.openReleasePage).not.toHaveBeenCalled();

    // Update
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));
    expect(api.download).toHaveBeenCalledTimes(1);
    await emit(makeState({ phase: 'downloading', latest: LATEST, progress: { bytesDone: 500, bytesTotal: 1000 } }));
    expect(within(dialog).getByText('Downloading VBLIS 0.10.2… 500 B of 1000 B')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Update' })).toBeNull();

    // Cancel: back to available, with Update again and no new toast
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(api.cancel).toHaveBeenCalledTimes(1);
    await emit(makeState({ phase: 'available', latest: LATEST }));
    expect(within(dialog).queryByRole('button', { name: 'Cancel' })).toBeNull();
    expect(toastAction("What's new")).toBeNull();

    // Update again, to the end
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));
    expect(api.download).toHaveBeenCalledTimes(2);
    await emit(makeState({ phase: 'downloading', latest: LATEST, progress: { bytesDone: 1000, bytesTotal: 1000 } }));
    await emit(makeState({ phase: 'ready', latest: LATEST }));
    expect(within(dialog).getByText('Or it installs when you close VBLIS.')).toBeTruthy();
    expect(toastAction('Restart now')).toBeNull(); // the window has the button; a toast would cover its own ones
    fireEvent.click(within(dialog).getByRole('button', { name: 'Restart to update' }));
    expect(api.install).toHaveBeenCalledTimes(1);

    // the notes window stays until it is closed, and Esc closes it
    expect(screen.getByRole('dialog', { name: "What's new in VBLIS 0.10.2" })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: "What's new in VBLIS 0.10.2" })).toBeNull();
  });

  it('makes nothing but text out of the notes of a release', async () => {
    const { emit } = installBridge();
    render(<App />);
    await screen.findByText('Ready to Search');
    await emit(makeState({ phase: 'available', latest: LATEST }));
    fireEvent.click(toastAction("What's new"));
    const dialog = screen.getByRole('dialog', { name: "What's new in VBLIS 0.10.2" });
    expect(dialog.querySelector('script')).toBeNull();
    expect(within(dialog).getByText('<script>window.hacked = 1</script>', { exact: false })).toBeTruthy();
    expect(window.hacked).toBeUndefined();
  });

  it('opens the notes window from What\'s new in Settings, and closes it when a check finds nothing any more', async () => {
    const { emit } = installBridge(makeState({ phase: 'available', latest: LATEST }));
    localStorage.setItem(NOTIFIED_STORAGE_KEY, JSON.stringify('0.10.2'));
    render(<App />);
    await screen.findByText('Ready to Search');
    fireEvent.click(gear());
    fireEvent.click(screen.getByRole('tab', { name: 'About and updates' }));
    fireEvent.click(screen.getByRole('button', { name: "What's new" }));
    expect(screen.getByRole('dialog', { name: "What's new in VBLIS 0.10.2" })).toBeTruthy();

    await emit(makeState({ phase: 'checking', latest: LATEST }));
    expect(screen.getByRole('dialog', { name: "What's new in VBLIS 0.10.2" })).toBeTruthy();
    await emit(makeState({ phase: 'idle', checkedAt: '2026-12-21T10:00:00Z' }));
    expect(screen.queryByRole('dialog', { name: "What's new in VBLIS 0.10.2" })).toBeNull();
  });

  it('keeps the dot on the gear while a known update is checked again', async () => {
    const { emit } = installBridge();
    render(<App />);
    await screen.findByText('Ready to Search');
    await emit(makeState({ phase: 'available', latest: LATEST }));
    expect(screen.getByTestId('update-dot')).toBeTruthy();
    await emit(makeState({ phase: 'checking', latest: LATEST }));
    expect(screen.getByTestId('update-dot')).toBeTruthy();
    await emit(makeState({ phase: 'available', latest: LATEST, error: { code: 'offline' } }));
    expect(screen.getByTestId('update-dot')).toBeTruthy();
  });

  it('toasts an update of a portable build once per version, with What\'s new opening the notes', async () => {
    const { api, emit } = installBridge(makeState({ kind: 'portable' }));
    render(<App />);
    await screen.findByText('Ready to Search');
    await emit(makeState({ kind: 'portable', phase: 'available', latest: LATEST }));
    expect(screen.getByText('VBLIS 0.10.2 is available.')).toBeTruthy();
    fireEvent.click(toastAction("What's new"));
    const dialog = screen.getByRole('dialog', { name: "What's new in VBLIS 0.10.2" });
    expect(within(dialog).queryByRole('button', { name: 'Update' })).toBeNull();
    expect(within(dialog).getByText('The portable version does not update itself: download the new one from the release page.')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open the release page' }));
    expect(api.openReleasePage).toHaveBeenCalledTimes(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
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

    it('shows the owner a dot and a toast for a newer version, its notes, and a way to its release page', async () => {
      const open = vi.spyOn(window, 'open').mockImplementation(() => null);
      serverAnswer = {
        version: '0.10.1',
        latest: { version: '0.10.2', published_at: '2026-12-20T10:00:00Z', url: 'https://github.com/o/r/releases/tag/v0.10.2', notes: '- Ask **first**.' },
        checked_at: null,
        error: null
      };
      renderAs(true);
      expect(await screen.findByText('VBLIS 0.10.2 is available.')).toBeTruthy();
      expect(screen.getByTestId('update-dot')).toBeTruthy();
      fireEvent.click(toastAction("What's new"));
      const dialog = screen.getByRole('dialog', { name: "What's new in VBLIS 0.10.2" });
      expect(within(dialog).getByRole('region', { name: 'Release notes' }).textContent).toBe('Ask first.');
      expect(within(dialog).queryByRole('button', { name: 'Update' })).toBeNull();
      expect(within(dialog).getByText('Update the server by hand (see SERVER.md).')).toBeTruthy();
      expect(open).not.toHaveBeenCalled();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Open the release page' }));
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
