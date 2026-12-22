import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import i18n from '../../i18n';
import { POLL_INTERVAL_MS } from '../../hooks/useAnimeCharacters';
import { resetEscapeKeyForTests } from '../../hooks/useEscapeKey';
import { ReplicaContext } from '../../session/replicaContext';
import { DESKTOP_SESSION, SessionContext } from '../../session/sessionContext';
import { installPeopleBackend, makePeopleStatus, MIB, PEOPLE_OFF, respond } from '../../test/peopleFixtures';
import { PeopleSection } from './PeopleSection';

const READY = (extra = {}) => makePeopleStatus({ people: 4, faces: 90, photos_with_faces: 61, groups: 7, questions: 2, ...extra });

const section = ({ readOnly = false, uiTheme = 'modern', mode = 'desktop', onOpenPeople, setToast } = {}) => (
  <SessionContext.Provider value={{ ...DESKTOP_SESSION, mode }}>
    <ReplicaContext.Provider value={{ readOnly, replica: null }}>
      <PeopleSection uiTheme={uiTheme} onOpenPeople={onOpenPeople} setToast={setToast} />
    </ReplicaContext.Provider>
  </SessionContext.Provider>
);

const renderSection = async (status, options = {}) => {
  const backend = installPeopleBackend(status);
  const view = render(section(options));
  await screen.findByRole('switch');
  return { backend, ...view };
};

const theSwitch = () => screen.getByRole('switch', { name: 'Find people by their faces' });
const press = (name, scope = screen) => fireEvent.click(scope.getByRole('button', { name }));
const escape = () => fireEvent.keyDown(window, { key: 'Escape' });
// Lets the answer of a request arrive and be rendered.
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

describe('PeopleSection', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => {
    cleanup();
    resetEscapeKeyForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('reading the status', () => {
    it('shows a loading line until the status arrives', () => {
      vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
      render(section());
      expect(screen.getByRole('status').textContent).toBe('Reading the status…');
      expect(screen.queryByRole('switch')).toBeNull();
    });

    it('says so when the status cannot be read, and tries again', async () => {
      const backend = installPeopleBackend(PEOPLE_OFF());
      backend.handlers['GET /people/status'] = () => respond({ detail: 'x' }, 500);
      render(section());
      expect((await screen.findByRole('alert')).textContent).toBe('Could not read the status of this feature.');
      delete backend.handlers['GET /people/status'];
      press('Retry');
      expect(await screen.findByRole('switch')).toBeTruthy();
    });
  });

  describe('where there is nothing to show', () => {
    it('shows nothing on a read-only copy, and reads nothing', async () => {
      const backend = installPeopleBackend(READY());
      const { container } = render(section({ readOnly: true }));
      await settle();
      expect(container.firstChild).toBeNull();
      expect(backend.calls).toHaveLength(0);
    });

    it('shows nothing when the backend says it is not available', async () => {
      installPeopleBackend(makePeopleStatus({ available: false, enabled: false }));
      const { container } = render(section());
      await settle();
      expect(container.firstChild).toBeNull();
    });
  });

  describe('turned off', () => {
    it('shows the switch off with an explanation, and nothing else', async () => {
      await renderSection(PEOPLE_OFF());
      expect(screen.getByText('People in photos')).toBeTruthy();
      expect(theSwitch().getAttribute('aria-checked')).toBe('false');
      expect(screen.getByText('VBLIS finds the faces in your photos, so you can name people and search by them.')).toBeTruthy();
      expect(screen.queryByTestId('people-summary')).toBeNull();
      expect(screen.queryByTestId('people-delete')).toBeNull();
    });

    it('asks first, saying what happens, and turns on only after yes', async () => {
      const { backend } = await renderSection(PEOPLE_OFF());
      fireEvent.click(theSwitch());
      const box = screen.getByRole('group', { name: 'Turn on People in photos?' });
      expect(within(box).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
        'VBLIS looks for faces in your photos and stores a description of each face on this computer.',
        'Nothing is sent anywhere.',
        'About 37 MB are downloaded once.',
        'You can delete everything at any time.',
        'Only you, the owner, see the people.',
      ]);
      expect(backend.of('POST', '/people/enabled')).toHaveLength(0);
      press('Download and turn on', within(box));
      expect(await screen.findByTestId('people-download')).toBeTruthy();
      expect(backend.of('POST', '/people/enabled')[0].body).toEqual({ enabled: true });
      expect(screen.queryByTestId('people-enable-confirm')).toBeNull();
      expect(theSwitch().getAttribute('aria-checked')).toBe('true');
    });

    it('words it for a server in a browser', async () => {
      await renderSection(PEOPLE_OFF(), { mode: 'network' });
      fireEvent.click(theSwitch());
      const box = screen.getByTestId('people-enable-confirm');
      expect(within(box).getByText('VBLIS looks for faces in your photos and stores a description of each face on the computer that runs VBLIS.')).toBeTruthy();
      expect(within(box).getByText('Only the owner sees people, unless you allow an account to in Accounts.')).toBeTruthy();
      expect(within(box).queryByText('Only you, the owner, see the people.')).toBeNull();
    });

    it('asks also when the files are there, without a download', async () => {
      await renderSection(makePeopleStatus({ enabled: false, ready: false }));
      fireEvent.click(theSwitch());
      const box = screen.getByTestId('people-enable-confirm');
      expect(within(box).getByText('The files it needs are already downloaded.')).toBeTruthy();
      expect(within(box).getByRole('button', { name: 'Turn on' })).toBeTruthy();
    });

    it('changes nothing on Cancel or Esc', async () => {
      const { backend } = await renderSection(PEOPLE_OFF());
      fireEvent.click(theSwitch());
      press('Cancel');
      expect(screen.queryByTestId('people-enable-confirm')).toBeNull();
      fireEvent.click(theSwitch());
      escape();
      expect(screen.queryByTestId('people-enable-confirm')).toBeNull();
      expect(backend.calls.filter((call) => call.method === 'POST')).toHaveLength(0);
    });

    it('keeps the switch off and says why when turning on fails', async () => {
      const { backend } = await renderSection(PEOPLE_OFF());
      backend.handlers['POST /people/enabled'] = () => respond({ detail: 'x', code: 'unavailable' }, 409);
      fireEvent.click(theSwitch());
      press('Download and turn on');
      expect((await screen.findByRole('alert')).textContent).toBe("Your people can't be saved right now.");
      expect(theSwitch().getAttribute('aria-checked')).toBe('false');
    });

    it('cannot be turned on where the feature has no files', async () => {
      await renderSection(makePeopleStatus({ enabled: false, ready: false, assets: { state: 'unavailable' } }));
      expect(theSwitch().disabled).toBe(true);
      expect(screen.getByText('Not available in this version yet.')).toBeTruthy();
    });

    it('turns off without asking', async () => {
      const { backend } = await renderSection(READY());
      fireEvent.click(theSwitch());
      await settle();
      expect(backend.of('POST', '/people/enabled')[0].body).toEqual({ enabled: false });
      expect(theSwitch().getAttribute('aria-checked')).toBe('false');
      // What was found is still there, so it can still be deleted.
      expect(screen.getByTestId('people-delete')).toBeTruthy();
    });
  });

  describe('the download', () => {
    const DOWNLOADING = makePeopleStatus({
      ready: false, assets: { state: 'downloading', total_bytes: 40 * MIB, current_bytes: 10 * MIB, speed: MIB, eta: 30 },
    });

    it('shows the progress, the speed and the time left, and cancels', async () => {
      const { backend } = await renderSection(DOWNLOADING);
      const card = within(screen.getByTestId('people-download'));
      expect(card.getByRole('progressbar', { name: 'Download progress' }).getAttribute('aria-valuenow')).toBe('25');
      expect(card.getByText('10 MB of 40 MB')).toBeTruthy();
      expect(card.getByText('1 MB/s')).toBeTruthy();
      expect(card.getByText('30s left')).toBeTruthy();
      press('Cancel', card);
      expect((await screen.findByTestId('people-download-error')).textContent).toBe('The download was cancelled.');
      expect(backend.of('POST', '/people/download/cancel')).toHaveLength(1);
      expect(screen.queryByTestId('people-download')).toBeNull();
    });

    it('offers to try again after an error, with its detail', async () => {
      const { backend } = await renderSection(makePeopleStatus({
        ready: false, assets: { state: 'absent', error: 'failed', error_detail: 'timed out' },
      }));
      const error = screen.getByTestId('people-download-error');
      expect(error.textContent).toContain("The download didn't finish.");
      expect(error.textContent).toContain('timed out');
      press('Retry');
      expect(await screen.findByTestId('people-download')).toBeTruthy();
      expect(backend.of('POST', '/people/download')).toHaveLength(1);
    });

    it('offers the download when the files are missing', async () => {
      await renderSection(makePeopleStatus({ ready: false, assets: { state: 'absent' } }));
      expect(screen.getByText("The face files aren't downloaded yet.")).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
    });

    it('reads again while it runs, and stops when it is done', async () => {
      vi.useFakeTimers();
      const backend = installPeopleBackend(DOWNLOADING);
      render(section());
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      backend.status = READY();
      await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS); });
      expect(screen.getByTestId('people-summary')).toBeTruthy();
      await act(async () => { await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 5); });
      expect(backend.gets()).toHaveLength(2);
    });

    it('offers to download again when the files cannot be read', async () => {
      const { backend } = await renderSection(makePeopleStatus({ ready: false, assets: { state: 'broken', error_detail: 'bad file' } }));
      expect(screen.getByTestId('people-broken-files').textContent).toContain('bad file');
      press('Download again');
      await settle();
      expect(backend.of('POST', '/people/download')).toHaveLength(1);
    });

    it('says so when the files are there but cannot be used', async () => {
      await renderSection(makePeopleStatus({ ready: false }));
      expect(screen.getByTestId('people-broken-files').textContent).toContain("Finding faces couldn't start.");
    });
  });

  describe('looking for faces', () => {
    const fact = (label) => screen.getByText(label).nextSibling.textContent;

    it('shows the numbers, and that all photos are done', async () => {
      await renderSection(READY({ scan: { total: 340, done: 340 } }));
      expect(fact('Photos with faces')).toBe('61');
      expect(fact('People named')).toBe('4');
      expect(fact('Groups without a name')).toBe('7');
      expect(fact('Questions waiting')).toBe('2');
      expect(screen.getByText('All photos have been looked through.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Start now' })).toBeNull();
    });

    it('shows how far it is while it runs', async () => {
      await renderSection(READY({ scan: { state: 'running', total: 340, done: 12, pending: 328 } }));
      expect(screen.getByText('Finding faces (12 of 340)')).toBeTruthy();
      const bar = screen.getByRole('progressbar', { name: 'Progress of finding faces' });
      expect(bar.getAttribute('aria-valuenow')).toBe('4');
      expect(bar.className).toContain('terminal-progress-track');
      expect(bar.firstChild.className).toContain('terminal-progress-fill');
      expect(screen.queryByRole('button', { name: 'Start now' })).toBeNull();
    });

    it.each([
      ['queued', 'Waiting to find faces.'],
      ['paused', 'Finding faces is paused. Resume it in the task queue.'],
    ])('says it is %s', async (state, sentence) => {
      await renderSection(READY({ scan: { state, total: 10, pending: 10, failed: 0 } }));
      expect(screen.getByText(sentence)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Start now' })).toBeNull();
    });

    it('starts what is waiting', async () => {
      const { backend } = await renderSection(READY({ scan: { total: 10, done: 9, pending: 1 } }));
      expect(screen.getByText("1 photo hasn't been looked through yet.")).toBeTruthy();
      press('Start now');
      expect(await screen.findByText('Waiting to find faces.')).toBeTruthy();
      expect(backend.of('POST', '/people/scan')[0].body).toEqual({ retry_failed: false });
    });

    it('tries the failed photos again', async () => {
      const { backend } = await renderSection(READY({ scan: { total: 10, done: 7, failed: 3 } }));
      expect(screen.getByText("3 photos couldn't be read.")).toBeTruthy();
      press('Try again');
      await settle();
      expect(backend.of('POST', '/people/scan')[0].body).toEqual({ retry_failed: true });
    });

    it('offers no start for files that are not reachable', async () => {
      await renderSection(READY({ scan: { total: 10, done: 5, pending: 5, reachable: false } }));
      expect(screen.getByTestId('people-unreachable').textContent).toContain("5 photos can't be looked through");
      expect(screen.queryByRole('button', { name: 'Start now' })).toBeNull();
    });

    it('keeps the old state when a start is refused', async () => {
      const { backend } = await renderSection(READY({ scan: { total: 10, done: 9, pending: 1 } }));
      backend.handlers['POST /people/scan'] = () => respond({ detail: 'x', code: 'not_ready' }, 409);
      press('Start now');
      expect((await screen.findByRole('alert')).textContent).toBe("The face files aren't ready yet.");
      expect(screen.getByRole('button', { name: 'Start now' })).toBeTruthy();
    });

    it.each([
      ['broken_file_moved', 'The file with your people was damaged.'],
      ['newer_version', 'Your people were saved by a newer version of VBLIS.'],
      ['unavailable', "Your people can't be opened or saved right now."],
      ['something_new', 'There is a problem with your saved people.'],
    ])('says what is wrong with the saved people (%s)', async (problem, sentence) => {
      await renderSection(READY({ problem }));
      expect(screen.getByTestId('people-problem').textContent).toContain(sentence);
    });
  });

  describe('the People window', () => {
    it('is opened by its button when it is ready', async () => {
      const onOpenPeople = vi.fn();
      await renderSection(READY(), { onOpenPeople });
      press('Open People');
      expect(onOpenPeople).toHaveBeenCalledTimes(1);
    });

    it('has no button without a way to open it', async () => {
      await renderSection(READY());
      expect(screen.queryByRole('button', { name: 'Open People' })).toBeNull();
    });

    it('has no button while the feature is not ready', async () => {
      await renderSection(makePeopleStatus({ ready: false, assets: { state: 'absent' } }), { onOpenPeople: vi.fn() });
      expect(screen.queryByRole('button', { name: 'Open People' })).toBeNull();
    });
  });

  describe('delete all face data', () => {
    it('lists what goes and needs a second click', async () => {
      const setToast = vi.fn();
      const { backend } = await renderSection(READY(), { setToast });
      press('Delete all face data');
      const box = screen.getByRole('group', { name: 'Delete all face data? This deletes:' });
      expect(within(box).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
        'the names you gave to people',
        'the faces found in your photos and their descriptions',
        'the small pictures of faces',
        'the two downloaded model files',
      ]);
      expect(within(box).getByText("Your photos are not touched. People in photos is turned off. This can't be undone.")).toBeTruthy();
      // The focus starts on Cancel, so a stray Enter deletes nothing.
      expect(document.activeElement.textContent).toBe('Cancel');
      expect(backend.of('POST', '/people/delete-all')).toHaveLength(0);
      const red = within(box).getByRole('button', { name: 'Delete all face data' });
      expect(red.className).toContain('bg-rose-600');
      fireEvent.click(red);
      await settle();
      expect(backend.of('POST', '/people/delete-all')[0].body).toEqual({ confirm: true });
      expect(setToast).toHaveBeenCalledWith({ message: 'All face data was deleted.', type: 'success' });
      expect(theSwitch().getAttribute('aria-checked')).toBe('false');
      expect(screen.queryByTestId('people-delete')).toBeNull();
    });

    it('is offered while the feature is off and its files are gone, as long as something is stored', async () => {
      await renderSection({ ...PEOPLE_OFF(), stored: true });
      expect(screen.getByTestId('people-delete')).toBeTruthy();
    });

    it('deletes nothing on Cancel or Esc', async () => {
      const { backend } = await renderSection(READY());
      press('Delete all face data');
      press('Cancel');
      press('Delete all face data');
      escape();
      expect(screen.queryByTestId('people-delete-confirm')).toBeNull();
      expect(backend.of('POST', '/people/delete-all')).toHaveLength(0);
    });

    it('keeps everything and shows no toast when it fails', async () => {
      const setToast = vi.fn();
      const { backend } = await renderSection(READY(), { setToast });
      backend.handlers['POST /people/delete-all'] = () => respond({ detail: 'A scan is still running.' }, 409);
      press('Delete all face data');
      press('Delete all face data', within(screen.getByTestId('people-delete-confirm')));
      expect((await screen.findByRole('alert')).textContent).toBe('A scan is still running.');
      expect(setToast).not.toHaveBeenCalled();
      expect(theSwitch().getAttribute('aria-checked')).toBe('true');
      expect(screen.getByTestId('people-summary')).toBeTruthy();
    });
  });

  it('works with the terminal theme switch', async () => {
    const { backend } = await renderSection(READY(), { uiTheme: 'terminal' });
    fireEvent.click(theSwitch());
    await settle();
    expect(backend.of('POST', '/people/enabled')).toHaveLength(1);
  });

  it('speaks Chinese', async () => {
    await i18n.changeLanguage('zh-CN');
    try {
      await renderSection(READY({ scan: { state: 'running', total: 340, done: 12, pending: 328 } }));
      expect(screen.getByText('照片中的人物')).toBeTruthy();
      expect(screen.getByText('正在查找人脸（12 / 340）')).toBeTruthy();
      expect(screen.getByRole('button', { name: '删除所有人脸数据' })).toBeTruthy();
    } finally {
      await i18n.changeLanguage('en');
    }
  });
});
