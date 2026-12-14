import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from './App';

// The terminal-theme logo needs canvas, which jsdom lacks.
vi.mock('./components/common/AsciiLogo', () => ({ AsciiLogo: () => 'ascii-logo-stub' }));

// The Back to top button of the results page, against the whole App and a fake backend. jsdom has no layout: the
// page's clientHeight is 0, so any scrollTop above 0 counts as "further than one visible height".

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
const foldersPayload = { folders: [{ path: '/photos', name: 'photos', exists: true, image_count: 3, video_count: 0, subfolder_count: 0, subfolders: [] }] };
const searchHits = { results: [{ path: '/photos/cat.jpg', media_type: 'image', score: 0.91, hash: 'h1' }, { path: '/photos/dog.jpg', media_type: 'image', score: 0.8, hash: 'h2' }] };
const json = (body) => ({ ok: true, json: async () => JSON.parse(JSON.stringify(body)) });

describe('App: Back to top', () => {
  const input = () => screen.getByPlaceholderText(/Search images/);
  const backToTop = () => screen.queryByRole('button', { name: 'Back to top' });
  const scrollPage = (page, top) => act(() => {
    page.scrollTop = top;
    page.dispatchEvent(new Event('scroll'));
  });

  beforeEach(() => {
    localStorage.clear();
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
      if (pathname === '/index/folders') return json(foldersPayload);
      if (pathname === '/search' && method === 'POST') return json(searchHits);
      return json({});
    }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.matchMedia;
    document.documentElement.classList.remove('dark');
    document.documentElement.removeAttribute('data-theme-style');
  });

  it('is not on the start page, however far it is scrolled', async () => {
    const { container } = render(<App />);
    await screen.findByText('Ready to Search');
    scrollPage(container.querySelector('.h-dvh'), 900);
    expect(backToTop()).toBeNull();
  });

  it('shows in the results after scrolling down, scrolls the page up and focuses the search box', async () => {
    const { container } = render(<App />);
    await screen.findByText('Ready to Search');
    fireEvent.change(input(), { target: { value: 'cats' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(screen.getAllByAltText('Result')).toHaveLength(2));

    const page = container.querySelector('.h-dvh');
    page.scrollTo = vi.fn();
    expect(backToTop()).toBeNull();
    scrollPage(page, 900);
    expect(backToTop()).toBeTruthy();

    document.activeElement?.blur?.();
    fireEvent.click(backToTop());
    expect(page.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
    expect(document.activeElement).toBe(input());

    scrollPage(page, 0);
    expect(backToTop()).toBeNull();
  });
});
