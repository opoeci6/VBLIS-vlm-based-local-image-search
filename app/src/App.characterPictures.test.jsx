import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from './App';
import { resetBackToCloseForTests } from './hooks/useBackToClose';
import { resetEscapeKeyForTests } from './hooks/useEscapeKey';

// The terminal-theme logo needs canvas, which jsdom lacks.
vi.mock('./components/common/AsciiLogo', () => ({ AsciiLogo: () => 'ascii-logo-stub' }));

// The pictures of a character in the Characters window, opened full size in the app's own lightbox: what it steps
// through, what Esc closes, where the belt is afterwards, and what leaves the window.

const BASE_STATUS = {
  is_indexing: false, percent: 0, progress: '0/0', total_files: 0, indexed_files: 0, current_file: '', errors: 0,
  failed_files: [], last_task_id: 0, is_downloading: false, download_total_bytes: 0, download_current_bytes: 0,
  download_speed: 0, download_eta: 0, download_error: null, cancel_download: false, is_loading_model: false,
  discovered_video_count: 0, indexed_video_frames: 0, is_rebuilding_video_thumbnails: false, rebuilt_video_frames: 0,
  total_video_frames_to_rebuild: 0, characters_ready: true,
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
const filterOptions = {
  total_files: 3, with_details: 3, unavailable: 0, missing_details: 0, media_types: { image: 3, video: 0 }, formats: [], years: [],
  registry_available: true, characters_available: true, character_count: 1,
};

const MIDORI_PREVIEW = { path: '/photos/m0.jpg', media_type: 'image', timestamp_seconds: null };
const characterList = {
  available: true,
  characters: [{
    id: 'd:1', en: 'Midori', zh: null, name: null, own: false, count: 3, preview: MIDORI_PREVIEW, series: [], names: [], mine: [],
    series_text: null, examples: null, needed: null,
  }],
  series: [], all_series: [],
};
const MIDORI_CHARACTER = { id: 'd:1', en: 'Midori', zh: null, name: null, source: 'vlm' };
const PICTURES = [0, 1, 2].map((index) => ({
  id: `rec-${index}`, path: `/photos/m${index}.jpg`, media_type: 'image', timestamp_seconds: null, name: `m${index}.jpg`,
  size: 10, place: null, score: null, score_kind: 'none', characters: [MIDORI_CHARACTER],
}));
const textHits = { results: [{ path: '/photos/cat.jpg', media_type: 'image', score: 0.91, hash: 'h1' }, { path: '/photos/dog.jpg', media_type: 'image', score: 0.8, hash: 'h2' }], query_ref: 'ref-1' };
const similarHits = { results: [{ path: '/photos/similar.jpg', media_type: 'image', score: 0.9, hash: 's1' }] };

const json = (body) => ({ ok: true, json: async () => JSON.parse(JSON.stringify(body)) });

describe('App: the pictures of a character opened from the Characters window', () => {
  let fetchMock;
  let coverBody;

  const pathOf = (url) => decodeURIComponent(new URL(String(url)).pathname);
  const calls = (path, method = 'GET') => fetchMock.mock.calls.filter(([url, init]) => pathOf(url) === path && (init?.method || 'GET') === method);

  const start = async () => {
    render(<App />);
    await screen.findByText('Ready to Search');
    await waitFor(() => expect(screen.getByRole('button', { name: /^Search filters/ })).toBeTruthy());
  };
  // Filters, Choose characters, the details of Midori, the belt loaded
  const openPanel = async () => {
    fireEvent.click(screen.getByRole('button', { name: /^Search filters/ }));
    const filters = await screen.findByRole('dialog', { name: 'Search filters' });
    fireEvent.click(await within(filters).findByRole('button', { name: /Choose characters|Change/ }));
    const found = await screen.findByRole('dialog', { name: 'Characters' });
    fireEvent.click(await within(found).findByRole('button', { name: 'Details of Midori' }));
    const panel = await within(found).findByRole('complementary');
    await within(panel).findByText('1 / 3');
    return found;
  };
  const beltOf = (found) => within(found).getByRole('group', { name: /Pictures of this character/ });
  const middleOf = (found) => within(beltOf(found)).getAllByTestId('belt-place').find((place) => place.dataset.place === '0');
  const lightbox = () => screen.getByAltText('Full size result').closest('.app-overlay');
  const press = (key = 'Escape') => fireEvent.keyDown(document.body, { key });

  beforeEach(() => {
    localStorage.clear();
    resetBackToCloseForTests();
    resetEscapeKeyForTests();
    window.matchMedia = vi.fn().mockReturnValue({ matches: false });
    vi.stubGlobal('matchMedia', window.matchMedia);
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    coverBody = null;
    fetchMock = vi.fn(async (url, init) => {
      const pathname = pathOf(url);
      const method = init?.method || 'GET';
      if (pathname === '/models' && method === 'GET') return json(modelsPayload);
      if (pathname === '/status') return json(BASE_STATUS);
      if (pathname === '/settings/gpu' && method === 'GET') return json(gpuPayload);
      if (pathname === '/queue') return json(queuePayload);
      if (pathname === '/index/folders') return json(foldersPayload);
      if (pathname === '/search' && method === 'POST') return json(textHits);
      if (pathname === '/search/similar' && method === 'POST') return json(similarHits);
      if (pathname === '/search/filter-options') return json(filterOptions);
      if (pathname === '/characters/list') return json(characterList);
      if (pathname === '/characters/status') return json({ enabled: true, ready: true, assets: { state: 'ready' }, tagging: {}, characters: 1, tagged_files: 3 });
      if (pathname === '/characters/d:1/pictures') {
        const params = new URL(String(url)).searchParams;
        const offset = Number(params.get('offset'));
        const limit = Number(params.get('limit'));
        return json({ available: true, id: 'd:1', count: 3, offset, next_offset: null, results: PICTURES.slice(offset, offset + limit) });
      }
      if (pathname === '/characters/d:1/cover' && method === 'POST') {
        coverBody = JSON.parse(init.body);
        return json({ preview: { path: coverBody.path, media_type: 'image', timestamp_seconds: null } });
      }
      if (pathname === '/characters/fix' && method === 'POST') return json({ characters: [] });
      return json({});
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.matchMedia;
  });

  it('steps through the pictures of the belt, with Use as cover, and Esc closes only the view', async () => {
    await start();
    const found = await openPanel();
    fireEvent.click(middleOf(found));

    expect(screen.getByAltText('Full size result').getAttribute('src')).toContain('m0.jpg');
    expect(within(lightbox()).getByText('1 / 3')).toBeTruthy();
    // The first picture is the cover
    expect(within(lightbox()).getByRole('button', { name: 'Cover' }).disabled).toBe(true);
    fireEvent.click(within(lightbox()).getByRole('button', { name: 'Next picture' }));
    expect(screen.getByAltText('Full size result').getAttribute('src')).toContain('m1.jpg');
    expect(within(lightbox()).getByText('2 / 3')).toBeTruthy();

    fireEvent.click(within(lightbox()).getByRole('button', { name: 'Use as cover' }));
    await waitFor(() => expect(coverBody).toEqual({ path: '/photos/m1.jpg', timestamp_seconds: null }));
    expect(await within(lightbox()).findByRole('button', { name: 'Cover' })).toBeTruthy();
    expect(within(lightbox()).queryByRole('button', { name: 'Use as cover' })).toBeNull();
    // The window's list is loaded again, and its belt shows the mark too
    await waitFor(() => expect(calls('/characters/list').length).toBeGreaterThan(1));

    press();
    expect(screen.queryByAltText('Full size result')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Characters' })).toBeTruthy();
    expect(within(screen.getByRole('dialog', { name: 'Characters' })).getByRole('complementary')).toBeTruthy();
    // The belt moved to the picture last seen
    expect(within(found).getByText('2 / 3')).toBeTruthy();
    expect(within(found).getByText('Cover')).toBeTruthy();

    press();
    expect(within(found).queryByRole('complementary')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Characters' })).toBeTruthy();
  });

  it('moves the belt to the picture the view was closed on', async () => {
    await start();
    const found = await openPanel();
    fireEvent.click(middleOf(found));
    fireEvent.click(within(lightbox()).getByRole('button', { name: 'Next picture' }));
    fireEvent.click(within(lightbox()).getByRole('button', { name: 'Next picture' }));
    fireEvent.click(within(lightbox()).getByRole('button', { name: 'Close' }));
    expect(screen.queryByAltText('Full size result')).toBeNull();
    expect(within(found).getByText('3 / 3')).toBeTruthy();
  });

  it('opens a picture of the page of all pictures, over the window, and Esc leaves the page where it was', async () => {
    await start();
    const found = await openPanel();
    fireEvent.click(within(found).getByRole('button', { name: 'All 3 pictures' }));
    fireEvent.click(await within(found).findByRole('button', { name: 'Open picture 2' }));

    expect(screen.getByAltText('Full size result').getAttribute('src')).toContain('m1.jpg');
    expect(within(lightbox()).getByText('2 / 3')).toBeTruthy();
    fireEvent.click(within(lightbox()).getByRole('button', { name: 'Next picture' }));
    expect(screen.getByAltText('Full size result').getAttribute('src')).toContain('m2.jpg');
    press();
    expect(screen.queryByAltText('Full size result')).toBeNull();
    expect(within(found).getByRole('button', { name: 'Open picture 3' })).toBeTruthy();
    // Back to the panel: the belt starts on the picture seen last
    press();
    expect(await within(found).findByText('3 / 3')).toBeTruthy();
  });

  it('closes the Characters window on Find similar, so the results are in view', async () => {
    await start();
    const found = await openPanel();
    fireEvent.click(middleOf(found));
    fireEvent.click(within(lightbox()).getByRole('button', { name: 'Find similar' }));
    await waitFor(() => expect(calls('/search/similar', 'POST')).toHaveLength(1));
    expect(screen.queryByRole('dialog', { name: 'Characters' })).toBeNull();
    expect(screen.queryByAltText('Full size result')).toBeNull();
  });

  it('closes the Characters window on a character of the picture', async () => {
    await start();
    const found = await openPanel();
    fireEvent.click(middleOf(found));
    fireEvent.click(within(lightbox()).getByRole('button', { name: 'Midori' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Characters' })).toBeNull());
    expect(screen.queryByAltText('Full size result')).toBeNull();
  });

  it('loads the window\'s list again after the characters of a picture were corrected in the view', async () => {
    await start();
    const found = await openPanel();
    fireEvent.click(middleOf(found));
    const before = calls('/characters/list').length;
    fireEvent.click(await within(lightbox()).findByRole('button', { name: 'Not this character: Midori' }));
    await waitFor(() => expect(calls('/characters/fix', 'POST')).toHaveLength(1));
    await waitFor(() => expect(calls('/characters/list').length).toBe(before + 1));
    // The view and the window both stay
    expect(screen.getByAltText('Full size result')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Characters' })).toBeTruthy();
  });

  it('keeps the lightbox of the results as it was: no cover button', async () => {
    await start();
    fireEvent.change(screen.getByPlaceholderText(/Search images/), { target: { value: 'cat' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click((await screen.findAllByAltText('Result'))[0]);
    expect(screen.getByAltText('Full size result').getAttribute('src')).toContain('cat.jpg');
    expect(within(lightbox()).getByText('1 / 2')).toBeTruthy();
    expect(within(lightbox()).queryByRole('button', { name: 'Use as cover' })).toBeNull();
    expect(within(lightbox()).queryByRole('button', { name: 'Cover' })).toBeNull();
  });
});
