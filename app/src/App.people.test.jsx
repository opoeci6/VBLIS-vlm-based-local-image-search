import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import App from './App';
import { resetBackToCloseForTests } from './hooks/useBackToClose';
import { resetEscapeKeyForTests } from './hooks/useEscapeKey';
import { SessionProvider } from './session/SessionProvider';
import { makePeopleStatus } from './test/peopleFixtures';
import { ANNA, BEN, layOut, makeFace, makeViewerBackend } from './test/peopleViewerFixtures';

// The terminal-theme logo needs canvas, which jsdom lacks.
vi.mock('./components/common/AsciiLogo', () => ({ AsciiLogo: () => 'ascii-logo-stub' }));

// People in photos in the whole App: the filter and its chips, the People window opened from three places, and what
// follows a change. The window itself has its own tests; here it is a stand-in that shows what the App hands it.
const windowProps = vi.hoisted(() => ({ current: null }));
vi.mock('./components/people/PeopleWindow', () => ({
  PeopleWindow: (props) => {
    windowProps.current = props;
    if (!props.isOpen) return null;
    return (
      <div role="dialog" aria-label="People window">
        <span data-testid="start-person">{props.startPersonId ?? 'none'}</span>
        <button type="button" onClick={props.onClose}>Close window</button>
      </div>
    );
  },
}));
vi.mock('./components/characters/window/CharactersWindow', () => ({
  CharactersWindow: ({ isOpen, onOpenPicture }) => (isOpen ? (
    <div role="dialog" aria-label="Characters window">
      <button type="button" onClick={() => onOpenPicture([{ id: '/photos/midori.jpg', path: '/photos/midori.jpg', media_type: 'image' }], 0)}>
        Open a picture
      </button>
    </div>
  ) : null),
}));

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
const foldersPayload = { folders: [{ path: '/photos', name: 'photos', exists: true, image_count: 2, video_count: 0, subfolder_count: 0, subfolders: [] }] };
const baseOptions = {
  total_files: 2, with_details: 2, unavailable: 0, missing_details: 0, media_types: { image: 2, video: 0 }, formats: [], years: [],
  registry_available: true, people_available: true, people_count: 2,
};

const hit = (path, people) => ({ id: path, path, media_type: 'image', score: 0.9, hash: path, people });
const HITS = () => [hit('/photos/one.jpg', [{ ...ANNA, source: 'auto' }]), hit('/photos/two.jpg', [])];

const json = (body) => ({ ok: true, status: 200, headers: new Headers(), json: async () => JSON.parse(JSON.stringify(body)) });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sessionInfo = (permissions) => ({
  signed_in: true, role: 'viewer', account: { id: 'v1', name: 'bob' },
  permissions: { originals: false, image_search: false, places: false, ...permissions },
  channel: 'network', secure: true, case_sensitive_paths: true, path_separator: '/', read_only: false, replica: null,
});

describe('App: People in photos', () => {
  let fetchMock;
  let backend;
  let status;
  let options;

  const pathOf = (url) => new URL(String(url)).pathname;
  const posts = (path) => fetchMock.mock.calls
    .filter(([url, init]) => pathOf(url) === path && init?.method === 'POST')
    .map(([, init]) => JSON.parse(init.body));
  const input = () => screen.getByPlaceholderText(/Search images/);
  const chips = () => screen.queryAllByTestId('person-chip').map((chip) => chip.textContent);
  const peopleWindow = () => screen.queryByRole('dialog', { name: 'People window' });
  const filtersPanel = () => screen.queryByRole('dialog', { name: 'Search filters' });
  const openFilters = async () => {
    fireEvent.click(screen.getByRole('button', { name: /^Search filters/ }));
    const panel = await screen.findByRole('dialog', { name: 'Search filters' });
    await waitFor(() => expect(within(panel).queryByText('Loading filter options...')).toBeNull());
    return panel;
  };
  const chooseButton = () => screen.queryByRole('button', { name: /Choose people/ });

  const start = async () => {
    const utils = render(<App />);
    await screen.findByText('Ready to Search');
    await screen.findByRole('button', { name: /^Search filters/ });
    return utils;
  };
  // Opens the window from the filters and shows the photos of these people, as its "Show photos" does
  const showPhotosOf = async (...persons) => {
    await openFilters();
    fireEvent.click(chooseButton());
    await act(async () => windowProps.current.onShowPeople(persons.map((person) => ({ ...person, photos: 1 }))));
    await waitFor(() => expect(posts('/browse').length).toBeGreaterThan(0));
  };
  const textSearch = async (text) => {
    fireEvent.change(input(), { target: { value: text } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(screen.getAllByAltText('Result').length).toBeGreaterThan(0));
  };
  const openFirstResult = () => fireEvent.click(screen.getAllByAltText('Result')[0]);
  const view = () => screen.queryByAltText('Full size result');

  beforeEach(() => {
    localStorage.clear();
    delete window.electronAPI;
    resetBackToCloseForTests();
    resetEscapeKeyForTests();
    window.matchMedia = vi.fn().mockReturnValue({ matches: false });
    vi.stubGlobal('matchMedia', window.matchMedia);
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    windowProps.current = null;
    status = { ...BASE_STATUS, people_ready: true };
    options = { ...baseOptions };
    backend = makeViewerBackend({
      photos: { '/photos/one.jpg': [makeFace('f1', [0.2, 0.2, 0.2, 0.3], { person: ANNA, source: 'auto' })] },
    });
    fetchMock = vi.fn(async (url, init) => {
      const pathname = pathOf(url);
      const method = init?.method || 'GET';
      if (pathname === '/people/status') return json(makePeopleStatus({ people: 2 }));
      const people = backend.answer(url, init);
      if (people !== null) return people;
      if (pathname === '/models' && method === 'GET') return json(modelsPayload);
      if (pathname === '/status') return json(status);
      if (pathname === '/settings/gpu' && method === 'GET') return json(gpuPayload);
      if (pathname === '/queue') return json(queuePayload);
      if (pathname === '/index/folders') return json(foldersPayload);
      if (pathname === '/search' && method === 'POST') return json({ results: HITS(), query_ref: 'ref-1' });
      if (pathname === '/search/ref' && method === 'POST') return json({ results: HITS(), query_ref: 'ref-1' });
      if (pathname === '/browse' && method === 'POST') return json({ results: HITS(), total: 2 });
      if (pathname === '/search/filter-options') return json(options);
      return json({});
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete window.matchMedia;
    document.documentElement.classList.remove('dark');
    document.documentElement.removeAttribute('data-theme-style');
  });

  describe('the filter', () => {
    it('has a button with how many people there are, which opens the window; closing brings the panel back', async () => {
      await start();
      await openFilters();
      expect(chooseButton().textContent).toBe('Choose people2 people');
      fireEvent.click(chooseButton());
      expect(peopleWindow()).toBeTruthy();
      expect(filtersPanel()).toBeNull();
      expect(screen.getByTestId('start-person').textContent).toBe('none');
      fireEvent.click(screen.getByRole('button', { name: 'Close window' }));
      expect(peopleWindow()).toBeNull();
      expect(filtersPanel()).toBeTruthy();
    });

    it('is not there when the options say people are not available', async () => {
      options = { ...baseOptions, people_available: false };
      await start();
      await openFilters();
      expect(chooseButton()).toBeNull();
    });

    it('shows the library of the chosen people, with a chip each, and names them on the button', async () => {
      await start();
      await showPhotosOf(ANNA, BEN);
      expect(peopleWindow()).toBeNull();
      expect(filtersPanel()).toBeNull();
      expect(posts('/browse').at(-1)).toEqual({ sort: 'newest', filters: { people: [ANNA.id, BEN.id] } });
      expect(chips()).toEqual(['Anna', 'Ben']);
      expect(screen.getByRole('button', { name: 'Search filters (1 active)' })).toBeTruthy();
      await openFilters();
      expect(screen.getByRole('button', { name: /Anna, Ben/ }).textContent).toBe('Anna, BenChange');
    });

    it('the x of a chip takes the person out; the last one of a library shown for it goes back to the start', async () => {
      await start();
      await showPhotosOf(ANNA, BEN);
      fireEvent.click(screen.getByRole('button', { name: 'Remove Anna' }));
      await waitFor(() => expect(posts('/browse').at(-1).filters).toEqual({ people: [BEN.id] }));
      fireEvent.click(screen.getByRole('button', { name: 'Remove Ben' }));
      expect(chips()).toEqual([]);
      expect(await screen.findByText('Ready to Search')).toBeTruthy();
    });

    it('goes with a text search, and the x of the search box clears words first, then the chips', async () => {
      await start();
      await showPhotosOf(ANNA);
      await textSearch('cat');
      expect(posts('/search').at(-1).filters).toEqual({ people: [ANNA.id] });
      fireEvent.click(screen.getByRole('button', { name: /^Clear search/ }));
      await waitFor(() => expect(posts('/browse')).toHaveLength(2));
      expect(chips()).toEqual(['Anna']);
      fireEvent.click(screen.getByRole('button', { name: /^Clear search/ }));
      expect(chips()).toEqual([]);
    });

    it('has its chips in the results console of the Terminal theme', async () => {
      localStorage.setItem('ui_theme_style', 'terminal');
      await start();
      await showPhotosOf(ANNA);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Remove filter: Anna' })).toBeTruthy());
      fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Anna' }));
      expect(chips()).toEqual([]);
    });
  });

  describe('for a viewer', () => {
    const renderViewer = async (permissions) => {
      render(
        <SessionProvider info={sessionInfo(permissions)} onSignOut={vi.fn()}>
          <App />
        </SessionProvider>
      );
      await screen.findByText('Ready to Search');
    };

    it('with the permission: the filter, the window and the chips', async () => {
      await renderViewer({ people: true });
      await showPhotosOf(ANNA);
      expect(chips()).toEqual(['Anna']);
    });

    it('without it: nothing about people, also when the server offers it', async () => {
      await renderViewer({ people: false });
      await openFilters();
      expect(chooseButton()).toBeNull();
      await textSearch('cat');
      openFirstResult();
      expect(screen.queryByTestId('lightbox-person')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Show faces' })).toBeNull();
    });
  });

  describe('turned off', () => {
    it('forgets the names of the results: none comes back when it is turned on again', async () => {
      await start();
      await textSearch('cat');
      openFirstResult();
      expect(screen.getByTestId('lightbox-person').textContent).toBe('Anna');
      status = { ...BASE_STATUS, people_ready: false };
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Show faces' })).toBeNull(), { timeout: 5000 });
      status = { ...BASE_STATUS, people_ready: true };
      expect(await screen.findByRole('button', { name: 'Show faces' }, { timeout: 5000 })).toBeTruthy();
      expect(screen.queryByTestId('lightbox-person')).toBeNull();
      fireEvent.keyDown(window, { key: 'Escape' });
      await waitFor(() => expect(view()).toBeNull());
      openFirstResult();
      expect(screen.queryByTestId('lightbox-person')).toBeNull();
    }, 15000);
  });

  describe('the window', () => {
    it('is not mounted while people are not ready', async () => {
      status = { ...BASE_STATUS, people_ready: false };
      options = { ...baseOptions, people_available: false };
      await start();
      await textSearch('cat');
      openFirstResult();
      expect(screen.queryByRole('button', { name: 'Show faces' })).toBeNull();
      expect(windowProps.current.isOpen).toBe(false);
    });

    it('opens from Settings, over it, and "Show photos" closes both', async () => {
      await start();
      fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
      fireEvent.click(await screen.findByRole('tab', { name: 'Search' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Open People' }));
      expect(peopleWindow()).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Close window' }));
      expect(screen.getByRole('button', { name: 'Open People' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Open People' }));
      await act(async () => windowProps.current.onShowPeople([ANNA]));
      expect(screen.queryByRole('button', { name: 'Open People' })).toBeNull();
      expect(peopleWindow()).toBeNull();
      await waitFor(() => expect(posts('/browse').at(-1)?.filters).toEqual({ people: [ANNA.id] }));
    });

    it('opens on a person from a face of the full-size view, which closes', async () => {
      await start();
      await textSearch('cat');
      openFirstResult();
      fireEvent.click(screen.getByRole('button', { name: 'Show faces' }));
      layOut(view(), { box: { left: 0, top: 0, width: 800, height: 600 }, natural: { width: 800, height: 600 } });
      fireEvent.click(await screen.findByRole('button', { name: 'Face 1 of 1: Anna' }));
      fireEvent.click(screen.getByRole('button', { name: 'Open Anna' }));
      expect(view()).toBeNull();
      expect(peopleWindow()).toBeTruthy();
      expect(screen.getByTestId('start-person').textContent).toBe(ANNA.id);
    });

    it('shows a picture over itself, stepping through its pictures', async () => {
      await start();
      await openFilters();
      fireEvent.click(chooseButton());
      const siblings = HITS();
      act(() => windowProps.current.onOpenPicture(siblings[1], siblings));
      expect(view().getAttribute('src')).toContain('two.jpg');
      expect(screen.getByText('2 / 2')).toBeTruthy();
      expect(peopleWindow()).toBeTruthy();
    });

    it('takes the place of the Characters window, when opened from a picture of that window', async () => {
      status = { ...BASE_STATUS, people_ready: true, characters_ready: true };
      options = { ...baseOptions, characters_available: true, character_count: 1 };
      backend.photos['/photos/midori.jpg'] = [makeFace('f2', [0.2, 0.2, 0.2, 0.3], { person: BEN, source: 'you' })];
      await start();
      await openFilters();
      fireEvent.click(screen.getByRole('button', { name: /Choose characters/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Open a picture' }));
      fireEvent.click(screen.getByRole('button', { name: 'Show faces' }));
      layOut(view(), { box: { left: 0, top: 0, width: 800, height: 600 }, natural: { width: 800, height: 600 } });
      fireEvent.click(await screen.findByRole('button', { name: 'Face 1 of 1: Ben' }));
      fireEvent.click(screen.getByRole('button', { name: 'Open Ben' }));
      expect(screen.queryByRole('dialog', { name: 'Characters window' })).toBeNull();
      expect(peopleWindow()).toBeTruthy();
    });

    it('a name under a photo shows that person only', async () => {
      await start();
      await showPhotosOf(BEN);
      openFirstResult();
      fireEvent.click(within(screen.getByRole('group', { name: 'People in this picture' })).getByRole('button', { name: 'Anna' }));
      expect(view()).toBeNull();
      await waitFor(() => expect(posts('/browse').at(-1).filters).toEqual({ people: [ANNA.id] }));
      expect(chips()).toEqual(['Anna']);
    });
  });

  describe('after a change', () => {
    it('in the window: a new name reaches the chip, a deleted person leaves the filter', async () => {
      await start();
      await showPhotosOf(ANNA, BEN);
      backend.people = [{ ...ANNA, name: 'Anna Lee', photos: 1 }, { ...BEN, photos: 1 }];
      await act(async () => windowProps.current.onChanged());
      await waitFor(() => expect(chips()).toEqual(['Anna Lee', 'Ben']));
      backend.people = [{ ...ANNA, name: 'Anna Lee', photos: 1 }];
      await act(async () => windowProps.current.onChanged());
      await waitFor(() => expect(chips()).toEqual(['Anna Lee']));
      await waitFor(() => expect(posts('/browse').at(-1).filters).toEqual({ people: [ANNA.id] }));
      // A change of the window's own is not one made "elsewhere" for it
      expect(windowProps.current.changeCount).toBe(0);
    });

    it('in the window: the search behind is done again', async () => {
      await start();
      await textSearch('cat');
      await openFilters();
      fireEvent.click(chooseButton());
      await act(async () => { windowProps.current.onChanged(); await sleep(400); });
      expect(posts('/search/ref')).toHaveLength(1);
      expect(fetchMock.mock.calls.filter(([url]) => pathOf(url) === '/people/list')).toHaveLength(0);
    });

    it('in the full-size view: the window hears of it, and the search waits until the view is closed', async () => {
      await start();
      await textSearch('cat');
      openFirstResult();
      fireEvent.click(screen.getByRole('button', { name: 'Show faces' }));
      layOut(view(), { box: { left: 0, top: 0, width: 800, height: 600 }, natural: { width: 800, height: 600 } });
      fireEvent.click(await screen.findByRole('button', { name: 'Face 1 of 1: Anna' }));
      fireEvent.click(screen.getByRole('button', { name: 'This is not Anna' }));
      await waitFor(() => expect(windowProps.current.changeCount).toBe(1));
      await act(async () => { await sleep(400); });
      expect(posts('/search/ref')).toHaveLength(0);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(view()).toBeNull();
      await waitFor(() => expect(posts('/search/ref')).toHaveLength(1));
    });
  });
});
