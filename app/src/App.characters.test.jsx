import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from './App';
import { resetBackToCloseForTests } from './hooks/useBackToClose';
import { resetEscapeKeyForTests } from './hooks/useEscapeKey';

// The terminal-theme logo needs canvas, which jsdom lacks.
vi.mock('./components/common/AsciiLogo', () => ({ AsciiLogo: () => 'ascii-logo-stub' }));

// The search box with anime characters, against the whole App and a fake backend: what each way of picking,
// removing and searching sends, and above all how many requests it sends.

const BASE_STATUS = {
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
const filterOptions = {
  total_files: 3, with_details: 3, unavailable: 0, missing_details: 0, media_types: { image: 3, video: 0 }, formats: [], years: [],
  registry_available: true, characters_available: true, character_count: 2,
};
const listed = (id, en, count) => ({ id, en, zh: null, name: null, own: false, count, preview: null, series: ['blue_archive'], names: [], mine: [], series_text: null, examples: null, needed: null });
const characterList = {
  available: true, characters: [listed('d:2', 'Momoi', 40), listed('d:1', 'Midori', 23)],
  series: [{ id: 'blue_archive', en: 'Blue Archive', zh: '蔚蓝档案', own: false }], all_series: [],
};
const textHits = { results: [{ path: '/photos/cat.jpg', media_type: 'image', score: 0.91, hash: 'h1' }, { path: '/photos/dog.jpg', media_type: 'image', score: 0.8, hash: 'h2' }], query_ref: 'ref-1' };
const libraryHits = { results: [{ path: '/photos/midori.jpg', media_type: 'image', score: null, score_kind: 'none', hash: 'h3' }], total: 1 };

const SERIES = [{ id: 'blue_archive', en: 'Blue Archive', zh: '蔚蓝档案' }];
const MIDORI = { id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false, series: SERIES, count: 23, exact: false };
const MOMOI = { id: 'd:2', en: 'Momoi', zh: '才羽桃井', name: null, own: false, series: SERIES, count: 40, exact: false };

const json = (body) => ({ ok: true, json: async () => JSON.parse(JSON.stringify(body)) });
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

describe('App: finding pictures by anime character', () => {
  let fetchMock;
  let status;
  let suggest;

  const pathOf = (url) => new URL(String(url)).pathname;
  const calls = (path, method = 'POST') => fetchMock.mock.calls.filter(([url, init]) => pathOf(url) === path && (init?.method || 'GET') === method);
  const bodyOf = (call) => JSON.parse(call[1].body);
  const input = () => screen.getByPlaceholderText(/Search images/);
  const chips = () => screen.queryAllByTestId('character-chip').map(chip => chip.textContent);
  const type = (text) => fireEvent.change(input(), { target: { value: text } });
  const searchButton = () => screen.getByRole('button', { name: 'Search' });
  const lastBody = (path) => bodyOf(calls(path).at(-1));

  const start = async () => {
    const utils = render(<App />);
    await screen.findByText('Ready to Search');
    await waitFor(() => expect(input().getAttribute('role')).toBe('combobox'));
    return utils;
  };
  // Types, waits for the list, clicks the row of that character.
  const pick = async (text, name) => {
    fireEvent.focus(input());
    type(text);
    fireEvent.click(await screen.findByRole('option', { name }));
  };
  const textSearch = async (text) => {
    type(text);
    fireEvent.click(searchButton());
    await waitFor(() => expect(screen.getAllByAltText('Result').length).toBeGreaterThan(0));
  };

  beforeEach(() => {
    localStorage.clear();
    resetBackToCloseForTests();
    resetEscapeKeyForTests();
    window.matchMedia = vi.fn().mockReturnValue({ matches: false });
    vi.stubGlobal('matchMedia', window.matchMedia);
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    status = { ...BASE_STATUS, characters_ready: true };
    suggest = (q) => (q.toLowerCase().startsWith('mid') ? [MIDORI] : q.toLowerCase().startsWith('mom') ? [MOMOI] : []);
    fetchMock = vi.fn(async (url, init) => {
      const pathname = pathOf(url);
      const method = init?.method || 'GET';
      if (pathname === '/models' && method === 'GET') return json(modelsPayload);
      if (pathname === '/status') return json(status);
      if (pathname === '/settings/gpu' && method === 'GET') return json(gpuPayload);
      if (pathname === '/queue') return json(queuePayload);
      if (pathname === '/index/folders') return json(foldersPayload);
      if (pathname === '/search' && method === 'POST') return json(textHits);
      if (pathname === '/search/ref' && method === 'POST') return json(textHits);
      if (pathname === '/search/image' && method === 'POST') return json(textHits);
      if (pathname === '/search/similar' && method === 'POST') return json(textHits);
      if (pathname === '/browse' && method === 'POST') return json(libraryHits);
      if (pathname === '/search/filter-options') return json(filterOptions);
      if (pathname === '/characters/list') return json(characterList);
      if (pathname === '/characters/status') return json({ enabled: true, ready: true, assets: { state: 'ready' }, tagging: {}, characters: 2, tagged_files: 3 });
      if (pathname === '/characters/suggest') return json({ suggestions: await suggest(new URL(String(url)).searchParams.get('q')) });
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
    document.documentElement.classList.remove('dark');
    document.documentElement.removeAttribute('data-theme-style');
  });

  describe('picking a suggestion', () => {
    it('with nothing searched before: a chip, an empty box and the library of that character in one request', async () => {
      await start();
      await pick('mid', /Midori/);

      expect(chips()).toEqual(['Midori']);
      expect(input().value).toBe('');
      await waitFor(() => expect(screen.getAllByAltText('Result')).toHaveLength(1));
      await sleep(500);
      expect(calls('/browse')).toHaveLength(1);
      expect(lastBody('/browse')).toEqual({ sort: 'newest', filters: { characters: ['d:1'] } });
      expect(calls('/search')).toHaveLength(0);
      expect(screen.getByRole('button', { name: 'Search filters (1 active)' })).toBeTruthy();
    });

    it('with a text search on screen: one request for the library, and the old search is not repeated', async () => {
      await start();
      await textSearch('cat');
      expect(calls('/search')).toHaveLength(1);

      await pick('midori', /Midori/);
      await waitFor(() => expect(screen.getAllByAltText('Result')).toHaveLength(1));
      await sleep(600);
      expect(calls('/browse')).toHaveLength(1);
      expect(lastBody('/browse').filters).toEqual({ characters: ['d:1'] });
      expect(calls('/search')).toHaveLength(1);
      expect(calls('/search/ref')).toHaveLength(0);
      expect(input().value).toBe('');
    });

    it('a second character: both in one request', async () => {
      await start();
      await pick('mid', /Midori/);
      await waitFor(() => expect(calls('/browse')).toHaveLength(1));
      await pick('mom', /Momoi/);
      await waitFor(() => expect(calls('/browse')).toHaveLength(2));
      await sleep(500);

      expect(chips()).toEqual(['Midori', 'Momoi']);
      expect(calls('/browse')).toHaveLength(2);
      expect(lastBody('/browse').filters).toEqual({ characters: ['d:1', 'd:2'] });
    });

    it('a character that is a chip already is not offered again', async () => {
      await start();
      await pick('mid', /Midori/);
      fireEvent.focus(input());
      type('mid');
      await sleep(400);
      expect(screen.queryByRole('listbox')).toBeNull();
    });

    it('while a text search is still in flight: the library wins', async () => {
      await start();
      let release;
      const slow = new Promise(resolve => { release = resolve; });
      const normal = fetchMock.getMockImplementation();
      fetchMock.mockImplementation(async (url, init) => {
        if (pathOf(url) === '/search' && init?.method === 'POST') {
          await slow;
          return json({ results: [{ path: '/photos/late.jpg', media_type: 'image', score: 0.9, hash: 'late' }] });
        }
        return normal(url, init);
      });
      type('cat');
      fireEvent.click(searchButton());
      await waitFor(() => expect(calls('/search')).toHaveLength(1));

      await pick('mid', /Midori/);
      await waitFor(() => expect(screen.getAllByAltText('Result')).toHaveLength(1));
      await act(async () => { release(); await sleep(50); });
      await sleep(400);
      expect(screen.getAllByAltText('Result')).toHaveLength(1);
      expect(screen.getByAltText('Result').getAttribute('src')).toContain('midori.jpg');
      expect(calls('/browse')).toHaveLength(1);
    });
  });

  describe('a chip and a text', () => {
    it('searches the words within the character, and removing the chip repeats the words without it', async () => {
      await start();
      await pick('mid', /Midori/);
      await waitFor(() => expect(calls('/browse')).toHaveLength(1));

      await textSearch('smiling');
      expect(lastBody('/search')).toMatchObject({ query: 'smiling', filters: { characters: ['d:1'] } });

      fireEvent.click(screen.getByRole('button', { name: 'Remove Midori' }));
      await waitFor(() => expect(calls('/search/ref')).toHaveLength(1));
      expect(lastBody('/search/ref')).toEqual({ query_ref: 'ref-1', top_k: 50, min_score: 0.1 });
      expect(chips()).toEqual([]);
      expect(calls('/browse')).toHaveLength(1);
    });

    it('removing the last chip of a library shown for it goes back to the start page, without a request', async () => {
      await start();
      await pick('mid', /Midori/);
      await waitFor(() => expect(screen.getAllByAltText('Result')).toHaveLength(1));

      fireEvent.click(screen.getByRole('button', { name: 'Remove Midori' }));
      expect(await screen.findByText('Ready to Search')).toBeTruthy();
      await sleep(500);
      expect(calls('/browse')).toHaveLength(1);
      expect(calls('/search')).toHaveLength(0);
      expect(screen.queryByAltText('Result')).toBeNull();
    });

    it('removing one of two chips shows the library of the other', async () => {
      await start();
      await pick('mid', /Midori/);
      await waitFor(() => expect(calls('/browse')).toHaveLength(1));
      await pick('mom', /Momoi/);
      await waitFor(() => expect(calls('/browse')).toHaveLength(2));

      fireEvent.click(screen.getByRole('button', { name: 'Remove Momoi' }));
      await waitFor(() => expect(calls('/browse')).toHaveLength(3));
      expect(lastBody('/browse').filters).toEqual({ characters: ['d:1'] });
      expect(chips()).toEqual(['Midori']);
    });

    it('Backspace in the empty box removes the last chip', async () => {
      await start();
      await pick('mid', /Midori/);
      await waitFor(() => expect(screen.getAllByAltText('Result')).toHaveLength(1));
      fireEvent.keyDown(input(), { key: 'Backspace' });
      expect(await screen.findByText('Ready to Search')).toBeTruthy();
      expect(chips()).toEqual([]);
    });
  });

  describe('with the other filters', () => {
    it('the x clears the text, the chips and the results, but not the other filters', async () => {
      await start();
      fireEvent.click(screen.getByRole('button', { name: /^Search filters/ }));
      const dialog = await screen.findByRole('dialog', { name: 'Search filters' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Images' }));
      fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));
      await pick('mid', /Midori/);
      await waitFor(() => expect(calls('/browse').length).toBeGreaterThan(0));
      await sleep(400);
      expect(lastBody('/browse').filters).toEqual({ media_type: 'image', characters: ['d:1'] });
      expect(screen.getByRole('button', { name: 'Search filters (2 active)' })).toBeTruthy();
      const before = fetchMock.mock.calls.length;

      fireEvent.click(screen.getByLabelText('Clear search text'));
      expect(await screen.findByText('Ready to Search')).toBeTruthy();
      expect(chips()).toEqual([]);
      expect(input().value).toBe('');
      expect(screen.getByRole('button', { name: 'Search filters (1 active)' })).toBeTruthy();
      expect(screen.getByText('Images only')).toBeTruthy();
      await sleep(500);
      expect(fetchMock.mock.calls.slice(before).filter(([url, init]) => ['/browse', '/search', '/search/ref'].includes(pathOf(url)) && init?.method === 'POST')).toHaveLength(0);
    });

    it('the x keeps the chips while there are words, and shows their library again; the next x clears them', async () => {
      await start();
      await pick('mid', /Midori/);
      await waitFor(() => expect(calls('/browse')).toHaveLength(1));
      await textSearch('swimsuit');
      expect(lastBody('/search')).toMatchObject({ query: 'swimsuit', filters: { characters: ['d:1'] } });

      fireEvent.click(screen.getByLabelText('Clear search text'));
      expect(input().value).toBe('');
      expect(document.activeElement).toBe(input());
      await waitFor(() => expect(calls('/browse')).toHaveLength(2));
      expect(lastBody('/browse').filters).toEqual({ characters: ['d:1'] });
      expect(chips()).toEqual(['Midori']);
      await sleep(400);
      expect(calls('/browse')).toHaveLength(2);
      expect(calls('/search/ref')).toHaveLength(0);

      fireEvent.click(screen.getByLabelText('Clear search text'));
      expect(await screen.findByText('Ready to Search')).toBeTruthy();
      expect(chips()).toEqual([]);
    });

    it('the x only empties the box when the words were not searched yet', async () => {
      await start();
      await pick('mid', /Midori/);
      await waitFor(() => expect(screen.getAllByAltText('Result')).toHaveLength(1));
      type('swim');
      const before = fetchMock.mock.calls.length;

      fireEvent.click(screen.getByLabelText('Clear search text'));
      expect(input().value).toBe('');
      expect(chips()).toEqual(['Midori']);
      await sleep(400);
      expect(screen.getAllByAltText('Result')).toHaveLength(1);
      expect(fetchMock.mock.calls.slice(before).filter(([url]) => ['/browse', '/search', '/search/ref'].includes(pathOf(url)))).toHaveLength(0);
    });

    it('the x with words and no chips goes back to the start page', async () => {
      await start();
      await textSearch('swimsuit');
      fireEvent.click(screen.getByLabelText('Clear search text'));
      expect(await screen.findByText('Ready to Search')).toBeTruthy();
      expect(calls('/browse')).toHaveLength(0);
    });

    // Filters, Choose characters: the window, with its cards loaded.
    const openWindow = async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Search filters/ }));
      const panel = await screen.findByRole('dialog', { name: 'Search filters' });
      fireEvent.click(await within(panel).findByRole('button', { name: /Choose characters|Change/ }));
      const found = await screen.findByRole('dialog', { name: 'Characters' });
      await within(found).findByRole('button', { name: /^Midori/ });
      return found;
    };
    const choose = (scope, name) => fireEvent.click(within(scope).getByRole('button', { name }));

    it('a character chosen in the window re-runs the search on screen with it, and is a chip in the box', async () => {
      await start();
      await textSearch('cat');
      const found = await openWindow();
      expect(screen.queryByRole('dialog', { name: 'Search filters' })).toBeNull();
      choose(found, /^Midori/);

      await waitFor(() => expect(calls('/search/ref')).toHaveLength(1));
      expect(lastBody('/search/ref')).toMatchObject({ query_ref: 'ref-1', filters: { characters: ['d:1'] } });
      expect(chips()).toEqual(['Midori']);
      choose(found, 'Clear');
      expect(chips()).toEqual([]);
    });

    it('closing the window goes back to the Filters panel, with the choice kept', async () => {
      await start();
      const found = await openWindow();
      choose(found, /^Midori/);
      choose(found, 'Close');
      expect(screen.queryByRole('dialog', { name: 'Characters' })).toBeNull();
      const panel = await screen.findByRole('dialog', { name: 'Search filters' });
      expect(await within(panel).findByRole('button', { name: /^Midori\s*Change/ })).toBeTruthy();
      expect(chips()).toEqual(['Midori']);
      expect(calls('/browse')).toHaveLength(0);
    });

    it('Show pictures shows the library of the chosen characters', async () => {
      await start();
      const found = await openWindow();
      choose(found, /^Midori/);
      choose(found, /^Momoi/);
      choose(found, 'Show pictures');
      expect(screen.queryByRole('dialog')).toBeNull();
      await waitFor(() => expect(screen.getAllByAltText('Result')).toHaveLength(1));
      await sleep(400);
      expect(calls('/browse')).toHaveLength(1);
      expect(lastBody('/browse').filters).toEqual({ characters: ['d:1', 'd:2'] });
    });

    it('Show pictures keeps the words in the box', async () => {
      await start();
      type('swimsuit');
      const found = await openWindow();
      choose(found, /^Midori/);
      choose(found, 'Show pictures');
      await waitFor(() => expect(calls('/search')).toHaveLength(1));
      expect(lastBody('/search')).toMatchObject({ query: 'swimsuit', filters: { characters: ['d:1'] } });
      expect(input().value).toBe('swimsuit');
    });

    it('opens over Settings, which Show pictures closes too', async () => {
      await start();
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
      fireEvent.click(await screen.findByRole('tab', { name: 'Models and GPU' }));
      fireEvent.click(await screen.findByRole('button', { name: /Choose characters/ }));
      const found = await screen.findByRole('dialog', { name: 'Characters' });
      fireEvent.click(await within(found).findByRole('button', { name: /^Midori/ }));
      choose(found, 'Show pictures');
      await waitFor(() => expect(calls('/browse')).toHaveLength(1));
      expect(screen.queryByRole('tab', { name: 'Models and GPU' })).toBeNull();
    });

    it('a picture search on screen is re-run with a character chosen in the window, and a pick in the box shows the library', async () => {
      const { container } = await start();
      const file = new File(['x'], 'cat.png', { type: 'image/png' });
      Object.defineProperty(file, 'path', { value: '/tmp/cat.png' });
      fireEvent.drop(container.firstChild, { dataTransfer: { files: [file], types: ['Files'] } });
      await waitFor(() => expect(screen.getAllByAltText('Result').length).toBeGreaterThan(0));

      const found = await openWindow();
      choose(found, /^Midori/);
      await waitFor(() => expect(calls('/search/ref')).toHaveLength(1));
      expect(lastBody('/search/ref').filters).toEqual({ characters: ['d:1'] });
      choose(found, 'Close');

      await pick('mom', /Momoi/);
      await waitFor(() => expect(calls('/browse')).toHaveLength(1));
      expect(lastBody('/browse').filters).toEqual({ characters: ['d:1', 'd:2'] });
      expect(calls('/search/ref')).toHaveLength(1);
    });
  });

  describe('Find similar in the full-size view', () => {
    it('closes the view, keeps the chips and shows the similar pictures from the top', async () => {
      const { container } = await start();
      await pick('mid', /Midori/);
      await waitFor(() => expect(screen.getAllByAltText('Result')).toHaveLength(1));
      const page = container.querySelector('.h-dvh');
      page.scrollTop = 700;
      fireEvent.click(screen.getByAltText('Result'));
      fireEvent.click(await screen.findByRole('button', { name: 'Find similar' }));

      await waitFor(() => expect(screen.getAllByAltText('Result')).toHaveLength(2));
      expect(lastBody('/search/similar')).toMatchObject({ id: '/photos/midori.jpg', filters: { characters: ['d:1'] } });
      expect(screen.queryByAltText('Full size result')).toBeNull();
      expect(screen.getByText('Visual Search')).toBeTruthy();
      expect(screen.getByText('midori.jpg')).toBeTruthy();
      expect(chips()).toEqual(['Midori']);
      expect(page.scrollTop).toBe(0);
    });
  });

  describe('Enter on an exact name', () => {
    const exact = { ...MIDORI, exact: true };

    it('shows that character, says so, and "as words instead" searches the text without the chip', async () => {
      suggest = () => [exact];
      await start();
      fireEvent.focus(input());
      type('小绿');
      await screen.findByRole('listbox');
      fireEvent.click(searchButton());

      await waitFor(() => expect(chips()).toEqual(['Midori']));
      expect(input().value).toBe('');
      expect(lastBody('/browse')).toEqual({ sort: 'newest', filters: { characters: ['d:1'] } });
      expect(calls('/search')).toHaveLength(0);
      const notice = screen.getByTestId('character-notice');
      expect(notice.textContent).toBe('Showing pictures of Midori. Search “小绿” as words instead');

      fireEvent.click(within(notice).getByRole('button'));
      await waitFor(() => expect(calls('/search')).toHaveLength(1));
      expect(lastBody('/search')).toEqual({ query: '小绿', top_k: 50, min_score: 0.1 });
      expect(chips()).toEqual([]);
      expect(input().value).toBe('小绿');
      expect(screen.queryByTestId('character-notice')).toBeNull();
      await sleep(500);
      expect(calls('/browse')).toHaveLength(1);
      expect(calls('/search')).toHaveLength(1);
    });

    it('the line goes away with the next search and with a chip change', async () => {
      suggest = () => [exact];
      await start();
      fireEvent.focus(input());
      type('midori');
      await screen.findByRole('listbox');
      fireEvent.click(searchButton());
      await screen.findByTestId('character-notice');

      suggest = () => [];
      await textSearch('smiling');
      expect(screen.queryByTestId('character-notice')).toBeNull();
      cleanup();
      fetchMock.mockClear();

      suggest = () => [exact];
      await start();
      fireEvent.focus(input());
      type('midori');
      await screen.findByRole('listbox');
      fireEvent.click(searchButton());
      await screen.findByTestId('character-notice');
      fireEvent.click(screen.getByRole('button', { name: 'Remove Midori' }));
      expect(screen.queryByTestId('character-notice')).toBeNull();
    });

    it('asks the backend when the suggestions loaded are for older text', async () => {
      suggest = (q) => (q === 'midori' ? [exact] : [MIDORI]);
      await start();
      fireEvent.focus(input());
      type('mid');
      await screen.findByRole('listbox');
      type('midori');
      fireEvent.click(searchButton());
      await waitFor(() => expect(chips()).toEqual(['Midori']));
      expect(calls('/search')).toHaveLength(0);
      expect(calls('/characters/suggest', 'GET').length).toBeLessThanOrEqual(3);
    });

    it('searches the words at once without a match, and after 400 ms at most with a slow or failing backend', async () => {
      await start();
      type('smiling');
      fireEvent.click(searchButton());
      await waitFor(() => expect(calls('/search')).toHaveLength(1));
      expect(chips()).toEqual([]);

      suggest = () => new Promise(() => {});
      type('midori');
      const started = Date.now();
      fireEvent.click(searchButton());
      await waitFor(() => expect(calls('/search')).toHaveLength(2), { timeout: 1500 });
      expect(Date.now() - started).toBeLessThan(800);
      expect(lastBody('/search').query).toBe('midori');
      expect(chips()).toEqual([]);

      suggest = () => { throw new Error('boom'); };
      type('midori2');
      fireEvent.click(searchButton());
      await waitFor(() => expect(calls('/search')).toHaveLength(3));
    });

    it('two exact matches are a words search', async () => {
      suggest = () => [exact, { ...MOMOI, exact: true }];
      await start();
      fireEvent.focus(input());
      type('midori');
      await screen.findByRole('listbox');
      fireEvent.click(searchButton());
      await waitFor(() => expect(calls('/search')).toHaveLength(1));
      expect(chips()).toEqual([]);
    });

    it('pressing Enter twice on a text that is not loaded yet adds the character once', async () => {
      suggest = () => [exact];
      await start();
      type('midori');
      fireEvent.submit(input().closest('form'));
      fireEvent.submit(input().closest('form'));
      await waitFor(() => expect(chips()).toEqual(['Midori']));
      await sleep(500);
      expect(calls('/browse')).toHaveLength(1);
      expect(calls('/search')).toHaveLength(0);
    });

    it('an Enter that commits an IME text is not a pick', async () => {
      await start();
      fireEvent.focus(input());
      type('mid');
      await screen.findByRole('listbox');
      fireEvent.keyDown(input(), { key: 'ArrowDown' });
      fireEvent.keyDown(input(), { key: 'Enter', isComposing: true });
      fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 });
      expect(chips()).toEqual([]);
      expect(calls('/browse')).toHaveLength(0);
    });
  });

  describe('while finding characters is off', () => {
    beforeEach(() => {
      status = { ...BASE_STATUS };
    });

    it('behaves as it always did: no requests about characters, no delay, no extra elements', async () => {
      render(<App />);
      await screen.findByText('Ready to Search');
      await sleep(100);
      fireEvent.focus(input());
      type('midori');
      await sleep(400);
      expect(calls('/characters/suggest', 'GET')).toHaveLength(0);
      expect(screen.queryByRole('combobox')).toBeNull();
      expect(screen.queryByRole('listbox')).toBeNull();

      fireEvent.click(searchButton());
      expect(calls('/search')).toHaveLength(1);
      expect(lastBody('/search')).toEqual({ query: 'midori', top_k: 50, min_score: 0.1 });
      fireEvent.keyDown(input(), { key: 'Backspace' });
      expect(chips()).toEqual([]);
    });

    it('offers no character section in the Filters panel', async () => {
      render(<App />);
      await screen.findByText('Ready to Search');
      fireEvent.click(screen.getByRole('button', { name: /^Search filters/ }));
      const dialog = await screen.findByRole('dialog', { name: 'Search filters' });
      await waitFor(() => expect(calls('/search/filter-options', 'GET')).toHaveLength(1));
      fireEvent.click(await within(dialog).findByRole('button', { name: 'Done' }));
      expect(screen.queryByRole('region', { name: 'Character' })).toBeNull();
    });
  });

  describe('when finding characters stops while chips are set', () => {
    it('hides the chips and sends no characters any more', async () => {
      await start();
      await pick('mid', /Midori/);
      await waitFor(() => expect(screen.getAllByAltText('Result')).toHaveLength(1));
      expect(chips()).toEqual(['Midori']);

      status = { ...BASE_STATUS, characters_ready: false };
      await waitFor(() => expect(chips()).toEqual([]), { timeout: 4000 });
      expect(screen.queryByRole('combobox')).toBeNull();
      await waitFor(() => expect(calls('/browse').length).toBeGreaterThanOrEqual(2), { timeout: 3000 });
      expect(lastBody('/browse')).toEqual({ sort: 'newest' });

      type('smiling');
      fireEvent.click(searchButton());
      await waitFor(() => expect(calls('/search')).toHaveLength(1));
      expect(lastBody('/search')).toEqual({ query: 'smiling', top_k: 50, min_score: 0.1 });
    }, 15000);
  });
});
