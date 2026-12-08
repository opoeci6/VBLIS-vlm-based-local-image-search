import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18n from '../../i18n';
import { resetEscapeKeyForTests } from '../../hooks/useEscapeKey';
import { ReplicaContext } from '../../session/replicaContext';
import { MIB, OFF, installBackend, makeStatus, respond } from '../../test/animeCharactersFixtures';
import { AnimeCharactersSection } from './AnimeCharactersSection';

// slice I's picker is replaced by a stub: it passes on what the section gives it and "picks" Midori on a click.
vi.mock('../characters/CharacterPicker', () => ({
  CharacterPicker: ({ onPick, onCancel, excludeIds, placeholder, disabled }) => (
    <div data-testid="picker" data-exclude={(excludeIds ?? []).join(',')}>
      <input aria-label={placeholder} disabled={disabled} />
      <button type="button" onClick={() => onPick({ id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false })}>pick Midori</button>
      <button type="button" onClick={onCancel}>close picker</button>
    </div>
  ),
}));

const MINA = `s:${'a'.repeat(32)}`;
const RIN = `s:${'b'.repeat(32)}`;
const MINA_PATH = `/characters/own/${encodeURIComponent(MINA)}`;
const RIN_PATH = `/characters/own/${encodeURIComponent(RIN)}`;

const OWN = [
  { id: MINA, name: 'Mina', series: 'My Show', count: 12, examples: 6, needed: 5 },
  { id: RIN, name: 'Rin', series: '', count: 3, examples: 3, needed: 5 },
];
const MIDORI = { id: 'd:1', en: 'Midori', zh: '才羽绿', name: 'Mimi', own: false, names: ['Mimi', 'Green'] };

const READY = (extra = {}) => makeStatus({ characters: 31, tagged_files: 1204, ...extra });

const renderSection = async (status, { readOnly = false, uiTheme = 'modern' } = {}) => {
  const backend = installBackend(status);
  const view = render(
    <ReplicaContext.Provider value={{ readOnly, replica: null }}>
      <AnimeCharactersSection uiTheme={uiTheme} />
    </ReplicaContext.Provider>
  );
  await screen.findByRole('switch');
  return { backend, ...view };
};

const theSwitch = () => screen.getByRole('switch', { name: 'Find pictures by character' });
const press = (name, scope = screen) => fireEvent.click(scope.getByRole('button', { name }));
const escape = () => fireEvent.keyDown(window, { key: 'Escape' });

describe('AnimeCharactersSection', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => {
    cleanup();
    resetEscapeKeyForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('reading the status', () => {
    it('shows a loading line until the status arrives', () => {
      vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
      render(<AnimeCharactersSection uiTheme="modern" />);
      expect(screen.getByRole('status').textContent).toBe('Reading the status…');
      expect(screen.queryByRole('switch')).toBeNull();
    });

    it('says so when the status cannot be read, and tries again', async () => {
      const backend = installBackend(OFF());
      backend.handlers['GET /characters/status'] = () => respond({ detail: 'down' }, 500);
      render(<AnimeCharactersSection uiTheme="modern" />);
      expect((await screen.findByRole('alert')).textContent).toBe('Could not read the status of this feature.');
      delete backend.handlers['GET /characters/status'];
      press('Retry');
      expect(await screen.findByRole('switch', { name: 'Find pictures by character' })).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('works in a browser: there is no window.electronAPI', async () => {
      expect(window.electronAPI).toBeUndefined();
      await renderSection(READY());
      expect(theSwitch().getAttribute('aria-checked')).toBe('true');
    });
  });

  describe('turning it on', () => {
    it('asks first when files are missing, with the size, then turns it on and shows the download', async () => {
      const { backend } = await renderSection(OFF());
      expect(theSwitch().getAttribute('aria-checked')).toBe('false');
      expect(screen.getByText(/recognizes about 2,750 popular anime characters/)).toBeTruthy();
      backend.handlers['POST /characters/enabled'] = () => respond(makeStatus({
        ready: false,
        assets: { state: 'downloading', total_bytes: 200 * MIB, current_bytes: 50 * MIB, speed: 5 * MIB, eta: 30 },
      }));

      fireEvent.click(theSwitch());
      const confirm = screen.getByTestId('anime-enable-confirm');
      expect(confirm.textContent).toContain('VBLIS first downloads 224 MB, then looks through your pictures in the background.');
      expect(confirm.textContent).toContain('Your pictures aren\'t uploaded anywhere.');
      expect(backend.of('POST', '/characters/enabled')).toHaveLength(0);

      press('Download and turn on', within(confirm));
      expect(await screen.findByTestId('anime-download')).toBeTruthy();
      expect(backend.of('POST', '/characters/enabled')[0].body).toEqual({ enabled: true });
      expect(screen.queryByTestId('anime-enable-confirm')).toBeNull();
      expect(theSwitch().getAttribute('aria-checked')).toBe('true');
    });

    it('leaves the question with Cancel or Esc, and sends nothing', async () => {
      const { backend } = await renderSection(OFF());
      fireEvent.click(theSwitch());
      press('Cancel', within(screen.getByTestId('anime-enable-confirm')));
      expect(screen.queryByTestId('anime-enable-confirm')).toBeNull();
      fireEvent.click(theSwitch());
      expect(screen.getByTestId('anime-enable-confirm')).toBeTruthy();
      escape();
      expect(screen.queryByTestId('anime-enable-confirm')).toBeNull();
      expect(backend.of('POST', '/characters/enabled')).toHaveLength(0);
      expect(theSwitch().getAttribute('aria-checked')).toBe('false');
    });

    it('moves the focus into the question', async () => {
      await renderSection(OFF());
      fireEvent.click(theSwitch());
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Download and turn on' }));
    });

    it('leaves the size out when it is not known', async () => {
      await renderSection(makeStatus({ enabled: false, ready: false, assets: { state: 'absent', size_bytes: 0 } }));
      fireEvent.click(theSwitch());
      expect(screen.getByTestId('anime-enable-confirm').textContent).toContain('VBLIS first downloads some files,');
    });

    it('turns it on at once when the files are on disk already', async () => {
      const { backend } = await renderSection(makeStatus({ enabled: false, ready: false, assets: { state: 'ready' } }));
      backend.handlers['POST /characters/enabled'] = () => respond(READY());
      fireEvent.click(theSwitch());
      expect(screen.queryByTestId('anime-enable-confirm')).toBeNull();
      await waitFor(() => expect(theSwitch().getAttribute('aria-checked')).toBe('true'));
      expect(backend.of('POST', '/characters/enabled')[0].body).toEqual({ enabled: true });
    });

    it('turns it off without asking', async () => {
      const { backend } = await renderSection(READY());
      backend.handlers['POST /characters/enabled'] = () => respond(makeStatus({ enabled: false, ready: false }));
      fireEvent.click(theSwitch());
      await waitFor(() => expect(theSwitch().getAttribute('aria-checked')).toBe('false'));
      expect(backend.of('POST', '/characters/enabled')[0].body).toEqual({ enabled: false });
      expect(screen.queryByTestId('anime-summary')).toBeNull();
    });

    it('is not available yet: the switch is disabled and says so', async () => {
      const { backend } = await renderSection(makeStatus({ enabled: false, ready: false, assets: { state: 'unavailable', size_bytes: 0 } }));
      expect(theSwitch().disabled).toBe(true);
      expect(screen.getByText('Not available in this version yet.')).toBeTruthy();
      fireEvent.click(theSwitch());
      expect(screen.queryByTestId('anime-enable-confirm')).toBeNull();
      expect(backend.of('POST', '/characters/enabled')).toHaveLength(0);
    });

    it('disables the controls while a change is being sent', async () => {
      const { backend } = await renderSection(READY());
      let release;
      backend.handlers['POST /characters/enabled'] = () => new Promise((resolve) => { release = () => resolve(respond(OFF())); });
      fireEvent.click(theSwitch());
      await waitFor(() => expect(theSwitch().disabled).toBe(true));
      expect(theSwitch().getAttribute('aria-busy')).toBe('true');
      expect(screen.getByRole('button', { name: 'Remove downloaded files' }).disabled).toBe(true);
      await act(async () => { release(); });
      await waitFor(() => expect(theSwitch().disabled).toBe(false));
    });

    it.each([
      ['not_ready', 409, "The character files aren't ready yet."],
      ['unavailable', 409, "Your characters can't be saved right now."],
    ])('says what the refusal %s means', async (code, status, sentence) => {
      const { backend } = await renderSection(READY());
      backend.handlers['POST /characters/enabled'] = () => respond({ detail: 'x', code }, status);
      fireEvent.click(theSwitch());
      expect((await screen.findByRole('alert')).textContent).toBe(sentence);
      expect(theSwitch().getAttribute('aria-checked')).toBe('true');
      expect(theSwitch().disabled).toBe(false);
    });

    it('shows the read-only sentence for a read-only refusal, and the network sentence when the server is gone', async () => {
      const { backend } = await renderSection(READY());
      backend.handlers['POST /characters/enabled'] = () => respond({ detail: 'x', code: 'read_only' }, 409);
      fireEvent.click(theSwitch());
      expect((await screen.findByRole('alert')).textContent).toBe(i18n.t('replica:refusedNoHost'));
      backend.handlers['POST /characters/enabled'] = () => { throw new Error('offline'); };
      fireEvent.click(theSwitch());
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe(i18n.t('session:server.errors.network')));
    });

    it('clears the sentence of a failure at the next change', async () => {
      const { backend } = await renderSection(READY());
      backend.handlers['POST /characters/enabled'] = () => respond({ detail: 'x', code: 'not_ready' }, 409);
      fireEvent.click(theSwitch());
      await screen.findByRole('alert');
      backend.handlers['POST /characters/enabled'] = () => respond(OFF());
      fireEvent.click(theSwitch());
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    });

    it('works in the terminal look too', async () => {
      await renderSection(OFF(), { uiTheme: 'terminal' });
      expect(theSwitch().getAttribute('aria-checked')).toBe('false');
      fireEvent.click(theSwitch());
      expect(screen.getByTestId('anime-enable-confirm')).toBeTruthy();
    });
  });

  describe('the download', () => {
    const DOWNLOADING = (extra = {}) => makeStatus({
      ready: false,
      assets: { state: 'downloading', total_bytes: 200 * MIB, current_bytes: 50 * MIB, speed: 5 * MIB, eta: 30, ...extra },
    });

    it('shows a bar with the amounts, the speed and the time left', async () => {
      await renderSection(DOWNLOADING());
      const card = screen.getByTestId('anime-download');
      expect(within(card).getByText('Downloading the character files')).toBeTruthy();
      const bar = within(card).getByRole('progressbar', { name: 'Download progress' });
      expect(bar.getAttribute('aria-valuenow')).toBe('25');
      expect(within(card).getByText('50 MB of 200 MB')).toBeTruthy();
      expect(within(card).getByText('25%')).toBeTruthy();
      expect(within(card).getByText('5 MB/s')).toBeTruthy();
      expect(within(card).getByText('30s left')).toBeTruthy();
    });

    it('shows "Preparing" and a bar of unknown length before the size is known', async () => {
      await renderSection(DOWNLOADING({ total_bytes: 0, current_bytes: 0, speed: 0, eta: 0 }));
      const card = screen.getByTestId('anime-download');
      expect(within(card).getByText('Preparing…')).toBeTruthy();
      expect(within(card).getByRole('progressbar').hasAttribute('aria-valuenow')).toBe(false);
    });

    it('cancels, then says so and offers Retry, which starts the download again', async () => {
      const { backend } = await renderSection(DOWNLOADING());
      backend.handlers['POST /characters/download/cancel'] = () => respond(makeStatus({ ready: false, assets: { state: 'absent', error: 'cancelled' } }));
      press('Cancel', within(screen.getByTestId('anime-download')));
      const box = await screen.findByTestId('anime-download-error');
      expect(box.getAttribute('role')).toBe('alert');
      expect(box.textContent).toBe('The download was cancelled.');
      expect(screen.queryByTestId('anime-download')).toBeNull();

      backend.handlers['POST /characters/download'] = () => respond(DOWNLOADING({ current_bytes: 0 }));
      press('Retry');
      expect(await screen.findByTestId('anime-download')).toBeTruthy();
      expect(backend.of('POST', '/characters/download')).toHaveLength(1);
    });

    it('shows a failure with its detail in small print, and Retry', async () => {
      await renderSection(makeStatus({ ready: false, assets: { state: 'absent', error: 'failed', error_detail: 'ConnectionError: reset by peer' } }));
      const box = screen.getByTestId('anime-download-error');
      expect(box.textContent).toContain("The download didn't finish. Check your internet connection and try again.");
      expect(box.textContent).toContain('ConnectionError: reset by peer');
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    });

    it('offers a plain Download when nothing was tried', async () => {
      const { backend } = await renderSection(makeStatus({ ready: false, assets: { state: 'absent' } }));
      expect(screen.getByText("The character files aren't downloaded yet.")).toBeTruthy();
      expect(screen.queryByTestId('anime-download-error')).toBeNull();
      backend.handlers['POST /characters/download'] = () => respond(DOWNLOADING());
      press('Download');
      expect(await screen.findByTestId('anime-download')).toBeTruthy();
    });

    it('says when the downloaded files cannot be used', async () => {
      await renderSection(makeStatus({ ready: false, assets: { state: 'ready' } }));
      expect(screen.getByTestId('anime-broken-files').textContent).toContain("The downloaded files can't be used.");
      expect(screen.getByRole('button', { name: 'Remove downloaded files' })).toBeTruthy();
    });
  });

  describe('when it is on', () => {
    it('shows how many characters were found in how many pictures', async () => {
      await renderSection(READY());
      const summary = screen.getByTestId('anime-summary');
      expect(within(summary).getByText('Characters found').nextSibling.textContent).toBe('31');
      expect(within(summary).getByText('Pictures with characters').nextSibling.textContent).toBe('1,204');
      expect(screen.queryByTestId('anime-tagging').textContent).toBe('');
    });

    it('shows the progress of the tagging', async () => {
      await renderSection(READY({ tagging: { state: 'running', done: 1204, total: 16115, pending: 14911 } }));
      const tagging = screen.getByTestId('anime-tagging');
      expect(within(tagging).getByText('Looking through your pictures: 1,204 of 16,115')).toBeTruthy();
      expect(within(tagging).getByRole('progressbar', { name: 'Progress of looking through your pictures' }).getAttribute('aria-valuenow')).toBe('7');
      // the time left is not known before the pace is steady
      expect(screen.queryByTestId('anime-time-left')).toBeNull();
    });

    it('says when the tagging waits or is paused', async () => {
      await renderSection(READY({ tagging: { state: 'queued', pending: 5 } }));
      expect(screen.getByText('Waiting to look through your pictures.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Start now' })).toBeNull();
      cleanup();
      await renderSection(READY({ tagging: { state: 'paused', pending: 5, done: 3, total: 8 } }));
      expect(screen.getByText('Looking through your pictures is paused. Resume it in the task queue.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Start now' })).toBeNull();
    });

    it('offers to start when pictures are left and nothing runs', async () => {
      const { backend } = await renderSection(READY({ tagging: { state: 'idle', pending: 1 } }));
      expect(screen.getByText("1 picture or video frame hasn't been looked through yet.")).toBeTruthy();
      backend.handlers['POST /characters/tag'] = () => respond(READY({ tagging: { state: 'queued', pending: 1 } }));
      press('Start now');
      expect(await screen.findByText('Waiting to look through your pictures.')).toBeTruthy();
      expect(backend.of('POST', '/characters/tag')[0].body).toEqual({ retry_failed: false });
    });

    it('says the plural for several pictures and frames', async () => {
      await renderSection(READY({ tagging: { state: 'idle', pending: 10700, reachable: true } }));
      expect(screen.getByText("10,700 pictures and video frames haven't been looked through yet.")).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Start now' })).toBeTruthy();
    });

    it('treats a backend that does not say whether the files are there as reachable', async () => {
      await renderSection(READY({ tagging: { state: 'idle', pending: 2 } }));
      expect(screen.getByText("2 pictures and video frames haven't been looked through yet.")).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Start now' })).toBeTruthy();
      expect(screen.queryByTestId('anime-unreachable')).toBeNull();
    });

    it('says why nothing can be started when none of the files can be read', async () => {
      await renderSection(READY({ tagging: { state: 'idle', pending: 10700, reachable: false } }));
      expect(screen.getByTestId('anime-unreachable').textContent).toBe(
        "10,700 pictures and video frames can't be looked through, because their files aren't there or have changed. Reconnect their drive, or re-sync their folder.",
      );
      expect(screen.queryByRole('button', { name: 'Start now' })).toBeNull();
      cleanup();
      await renderSection(READY({ tagging: { state: 'idle', pending: 1, reachable: false } }));
      expect(screen.getByTestId('anime-unreachable').textContent).toBe(
        "1 picture or video frame can't be looked through, because its file isn't there or has changed. Reconnect its drive, or re-sync its folder.",
      );
      expect(screen.queryByRole('button', { name: 'Start now' })).toBeNull();
    });

    it('does not show the unreachable message while the tagging waits, runs or is paused', async () => {
      await renderSection(READY({ tagging: { state: 'queued', pending: 5, reachable: false } }));
      expect(screen.queryByTestId('anime-unreachable')).toBeNull();
      cleanup();
      await renderSection(READY({ tagging: { state: 'paused', pending: 5, done: 3, total: 8, reachable: false } }));
      expect(screen.queryByTestId('anime-unreachable')).toBeNull();
    });

    it('shows the pictures that could not be read, and tries them again', async () => {
      const { backend } = await renderSection(READY({ tagging: { state: 'idle', failed: 3 } }));
      expect(screen.getByTestId('anime-failed').textContent).toContain("3 pictures couldn't be read.");
      backend.handlers['POST /characters/tag'] = () => respond(READY({ tagging: { state: 'queued', failed: 3, pending: 3 } }));
      press('Try again');
      await waitFor(() => expect(screen.getByText('Waiting to look through your pictures.')).toBeTruthy());
      expect(backend.of('POST', '/characters/tag')[0].body).toEqual({ retry_failed: true });
      // while the tagging waits, trying again is not offered
      expect(screen.getByRole('button', { name: 'Try again' }).disabled).toBe(true);
    });

    it('says one picture in the singular', async () => {
      await renderSection(READY({ tagging: { failed: 1 } }));
      expect(screen.getByTestId('anime-failed').textContent).toContain("1 picture couldn't be read.");
    });

    it.each([
      ['broken_file_moved', 'Your saved characters file was damaged. VBLIS set it aside and started a new one.'],
      ['newer_version', 'Your characters were saved by a newer version of VBLIS. Update VBLIS to use them.'],
      ['unavailable', "Your characters can't be opened or saved right now."],
      ['something_else', 'There is a problem with your saved characters.'],
    ])('says one sentence for the problem %s', async (problem, sentence) => {
      await renderSection(READY({ problem }));
      const box = screen.getByTestId('anime-problem');
      expect(box.getAttribute('role')).toBe('alert');
      expect(box.textContent).toBe(sentence);
    });

    it('shows no problem box without a problem', async () => {
      await renderSection(READY());
      expect(screen.queryByTestId('anime-problem')).toBeNull();
    });

    it('shows nothing of the lists or the summary while the files are still coming', async () => {
      await renderSection(makeStatus({ ready: false, assets: { state: 'downloading', total_bytes: 10, current_bytes: 1 }, own: OWN }));
      expect(screen.queryByTestId('anime-own')).toBeNull();
      expect(screen.queryByTestId('anime-names')).toBeNull();
      expect(screen.queryByTestId('anime-summary')).toBeNull();
    });
  });

  describe('your characters', () => {
    it('lists them with their series and how many pictures or examples they have', async () => {
      await renderSection(READY({ own: OWN }));
      const list = screen.getByTestId('anime-own');
      expect(within(list).getByText('Mina')).toBeTruthy();
      expect(within(list).getByText('My Show')).toBeTruthy();
      expect(within(list).getByText('12 pictures')).toBeTruthy();
      expect(within(list).getByText('Rin')).toBeTruthy();
      expect(within(list).getByText('3 of 5 examples: add 2 more so VBLIS can find others.')).toBeTruthy();
    });

    it('says how to make one when there is none', async () => {
      await renderSection(READY());
      expect(screen.getByTestId('anime-own').textContent).toContain(
        "You haven't made a character yet. To make one, open a picture full size and choose Add character."
      );
    });

    it('renames in place: name and series, then reads the list again', async () => {
      const { backend } = await renderSection(READY({ own: OWN }));
      backend.handlers[`PATCH ${MINA_PATH}`] = () => {
        backend.status = READY({ own: [{ ...OWN[0], name: 'Mina 2', series: 'New Show' }, OWN[1]] });
        return respond({ ok: true });
      };
      press('Rename Mina');
      const name = screen.getByLabelText('Name');
      expect(name.value).toBe('Mina');
      expect(document.activeElement).toBe(name);
      // nothing changed yet: nothing to save
      expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true);
      fireEvent.change(name, { target: { value: '  Mina 2 ' } });
      fireEvent.change(screen.getByLabelText('Series (optional)'), { target: { value: 'New Show' } });
      press('Save');
      expect(await screen.findByText('Mina 2')).toBeTruthy();
      expect(backend.of('PATCH', MINA_PATH)[0].body).toEqual({ name: 'Mina 2', series: 'New Show' });
      expect(screen.queryByLabelText('Name')).toBeNull();
      expect(screen.getByText('New Show')).toBeTruthy();
    });

    it('does not save an empty name', async () => {
      await renderSection(READY({ own: OWN }));
      press('Rename Mina');
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: '   ' } });
      expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(true);
    });

    it('says when the name is taken, and stays in the editor', async () => {
      const { backend } = await renderSection(READY({ own: OWN }));
      backend.handlers[`PATCH ${MINA_PATH}`] = () => respond({ detail: 'duplicate', code: 'duplicate_name' }, 409);
      press('Rename Mina');
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Rin' } });
      press('Save');
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toBe('You already have a character with that name.');
      expect(screen.getByLabelText('Name').value).toBe('Rin');
      expect(screen.getByRole('button', { name: 'Save' }).disabled).toBe(false);
    });

    it('leaves the editor with Cancel or Esc without closing anything else', async () => {
      const { backend } = await renderSection(READY({ own: OWN }));
      press('Rename Mina');
      press('Cancel');
      expect(screen.queryByLabelText('Name')).toBeNull();
      press('Rename Mina');
      escape();
      expect(screen.queryByLabelText('Name')).toBeNull();
      expect(screen.getByText('Mina')).toBeTruthy();
      expect(backend.of('PATCH', MINA_PATH)).toHaveLength(0);
    });

    it('deletes after a question that says the pictures stay', async () => {
      const { backend } = await renderSection(READY({ own: OWN }));
      backend.handlers[`POST ${RIN_PATH}/delete`] = () => {
        backend.status = READY({ own: [OWN[0]] });
        return respond({ ok: true });
      };
      press('Delete Rin');
      const confirm = screen.getByTestId('anime-own-delete-confirm');
      expect(confirm.textContent).toContain('Delete Rin? The pictures themselves stay.');
      // the focus starts on Cancel, so a stray Enter does no harm
      expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: 'Cancel' }));
      press('Cancel', within(confirm));
      expect(screen.queryByTestId('anime-own-delete-confirm')).toBeNull();
      expect(backend.of('POST', `${RIN_PATH}/delete`)).toHaveLength(0);

      press('Delete Rin');
      press('Delete', within(screen.getByTestId('anime-own-delete-confirm')));
      await waitFor(() => expect(screen.queryByText('Rin')).toBeNull());
      expect(backend.of('POST', `${RIN_PATH}/delete`)).toHaveLength(1);
      expect(screen.getByText('Mina')).toBeTruthy();
    });

    it('cancels the question with Esc', async () => {
      await renderSection(READY({ own: OWN }));
      press('Delete Rin');
      escape();
      expect(screen.queryByTestId('anime-own-delete-confirm')).toBeNull();
    });

    it('shows why a delete failed', async () => {
      const { backend } = await renderSection(READY({ own: OWN }));
      backend.handlers[`POST ${RIN_PATH}/delete`] = () => respond({ detail: 'x', code: 'unavailable' }, 409);
      press('Delete Rin');
      press('Delete', within(screen.getByTestId('anime-own-delete-confirm')));
      expect((await screen.findByRole('alert')).textContent).toBe("Your characters can't be saved right now.");
    });
  });

  describe('your names for characters', () => {
    it('lists them under the name the character has anyway, not under the name given', async () => {
      await renderSection(READY({ names_of: [MIDORI], names: { 'd:1': ['Mimi', 'Green'] } }));
      const list = screen.getByTestId('anime-names');
      expect(within(list).getByText('Midori')).toBeTruthy();
      expect(within(list).getByText('Mimi · Green')).toBeTruthy();
    });

    it('says when there is none', async () => {
      await renderSection(READY());
      expect(screen.getByTestId('anime-names').textContent).toContain("You haven't added any names yet.");
    });

    it('adds names: pick a character, type names, save', async () => {
      const { backend } = await renderSection(READY({ own: OWN }));
      backend.handlers['POST /characters/d%3A1/names'] = () => {
        backend.status = READY({ own: OWN, names_of: [{ ...MIDORI, names: ['Mido', 'Greenie'] }] });
        return respond({ ok: true });
      };
      press('Add names');
      // the characters the user made are not offered here
      expect(screen.getByTestId('picker').getAttribute('data-exclude')).toBe(`${MINA},${RIN}`);
      expect(screen.getByLabelText('Find a character')).toBeTruthy();
      press('pick Midori');
      expect(screen.queryByTestId('picker')).toBeNull();
      const editor = screen.getByTestId('anime-names-editor');
      expect(within(editor).getByText('Names for Midori')).toBeTruthy();
      const input = within(editor).getByLabelText('Add a name');
      expect(document.activeElement).toBe(input);
      expect(within(editor).getByRole('button', { name: 'Save' }).disabled).toBe(true);

      fireEvent.change(input, { target: { value: ' Mido ' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(input.value).toBe('');
      // a name still in the field when Save is pressed counts too
      fireEvent.change(input, { target: { value: 'Greenie' } });
      press('Save', within(editor));
      await waitFor(() => expect(screen.queryByTestId('anime-names-editor')).toBeNull());
      expect(backend.of('POST', '/characters/d%3A1/names')[0].body).toEqual({ names: ['Mido', 'Greenie'] });
      expect(screen.getByText('Mido · Greenie')).toBeTruthy();
    });

    it('starts from the names a character has when it is picked again', async () => {
      await renderSection(READY({ names_of: [MIDORI] }));
      press('Add names');
      press('pick Midori');
      const editor = screen.getByTestId('anime-names-editor');
      expect(within(editor).getByText('Mimi')).toBeTruthy();
      expect(within(editor).getByText('Green')).toBeTruthy();
    });

    it('closes the picker with its cancel, without an editor', async () => {
      await renderSection(READY());
      press('Add names');
      press('close picker');
      expect(screen.queryByTestId('picker')).toBeNull();
      expect(screen.queryByTestId('anime-names-editor')).toBeNull();
      expect(screen.getByRole('button', { name: 'Add names' })).toBeTruthy();
    });

    it('edits: removes one name and saves the rest', async () => {
      const { backend } = await renderSection(READY({ names_of: [MIDORI] }));
      backend.handlers['POST /characters/d%3A1/names'] = () => respond({ ok: true });
      press('Edit names of Midori');
      const editor = screen.getByTestId('anime-names-editor');
      press('Remove the name Mimi', within(editor));
      press('Save', within(editor));
      await waitFor(() => expect(backend.of('POST', '/characters/d%3A1/names')).toHaveLength(1));
      expect(backend.of('POST', '/characters/d%3A1/names')[0].body).toEqual({ names: ['Green'] });
    });

    it('ignores a name that is there already, whatever its case', async () => {
      await renderSection(READY({ names_of: [MIDORI] }));
      press('Edit names of Midori');
      const editor = screen.getByTestId('anime-names-editor');
      const input = within(editor).getByLabelText('Add a name');
      fireEvent.change(input, { target: { value: 'mimi' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(within(editor).getAllByRole('listitem')).toHaveLength(2);
      expect(input.value).toBe('');
      expect(within(editor).getByRole('button', { name: 'Save' }).disabled).toBe(true);
    });

    it('does not take Enter that confirms what an input method composed', async () => {
      await renderSection(READY({ names_of: [MIDORI] }));
      press('Edit names of Midori');
      const editor = screen.getByTestId('anime-names-editor');
      const input = within(editor).getByLabelText('Add a name');
      fireEvent.change(input, { target: { value: 'みどり' } });
      fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
      fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
      expect(within(editor).getAllByRole('listitem')).toHaveLength(2);
      expect(input.value).toBe('みどり');
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(within(editor).getAllByRole('listitem')).toHaveLength(3);
    });

    it('stops at 20 names', async () => {
      const many = Array.from({ length: 20 }, (_, index) => `Name ${index}`);
      await renderSection(READY({ names_of: [{ ...MIDORI, names: many }] }));
      press('Edit names of Midori');
      const editor = screen.getByTestId('anime-names-editor');
      expect(within(editor).getByLabelText('Add a name').disabled).toBe(true);
      expect(within(editor).getByText('A character can have up to 20 names.')).toBeTruthy();
    });

    it('leaves the editor with Cancel or Esc', async () => {
      const { backend } = await renderSection(READY({ names_of: [MIDORI] }));
      press('Edit names of Midori');
      press('Cancel');
      expect(screen.queryByTestId('anime-names-editor')).toBeNull();
      press('Edit names of Midori');
      escape();
      expect(screen.queryByTestId('anime-names-editor')).toBeNull();
      expect(backend.of('POST', '/characters/d%3A1/names')).toHaveLength(0);
    });

    it('shows why a save failed, and stays in the editor', async () => {
      const { backend } = await renderSection(READY({ names_of: [MIDORI] }));
      backend.handlers['POST /characters/d%3A1/names'] = () => respond({ detail: 'x', code: 'unavailable' }, 409);
      press('Edit names of Midori');
      const editor = screen.getByTestId('anime-names-editor');
      fireEvent.change(within(editor).getByLabelText('Add a name'), { target: { value: 'Extra' } });
      press('Save', within(editor));
      expect((await within(editor).findByRole('alert')).textContent).toBe("Your characters can't be saved right now.");
    });

    it('removes all the names of a character after a question', async () => {
      const { backend } = await renderSection(READY({ names_of: [MIDORI] }));
      backend.handlers['POST /characters/d%3A1/names'] = () => {
        backend.status = READY();
        return respond({ ok: true });
      };
      press('Remove names of Midori');
      const confirm = screen.getByTestId('anime-names-remove-confirm');
      expect(confirm.textContent).toContain('Remove your names for Midori?');
      press('Cancel', within(confirm));
      expect(backend.of('POST', '/characters/d%3A1/names')).toHaveLength(0);
      press('Remove names of Midori');
      press('Remove', within(screen.getByTestId('anime-names-remove-confirm')));
      await waitFor(() => expect(screen.queryByText('Mimi · Green')).toBeNull());
      expect(backend.of('POST', '/characters/d%3A1/names')[0].body).toEqual({ names: [] });
    });
  });

  describe('the downloaded files', () => {
    it('removes them after a question that says what stays', async () => {
      const { backend } = await renderSection(READY());
      expect(screen.getByText(
        'They take 224 MB. Your characters, names and corrections stay, and you can download the files again later.'
      )).toBeTruthy();
      backend.handlers['POST /characters/remove'] = () => respond(OFF());
      press('Remove downloaded files');
      const confirm = screen.getByTestId('anime-remove-confirm');
      expect(confirm.textContent).toContain('Your characters, names and corrections stay.');
      expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: 'Cancel' }));
      expect(backend.of('POST', '/characters/remove')).toHaveLength(0);
      press('Remove files', within(confirm));
      await waitFor(() => expect(screen.queryByTestId('anime-files')).toBeNull());
      expect(backend.of('POST', '/characters/remove')).toHaveLength(1);
      expect(theSwitch().getAttribute('aria-checked')).toBe('false');
    });

    it('leaves the question with Cancel or Esc', async () => {
      const { backend } = await renderSection(READY());
      press('Remove downloaded files');
      press('Cancel', within(screen.getByTestId('anime-remove-confirm')));
      expect(screen.queryByTestId('anime-remove-confirm')).toBeNull();
      press('Remove downloaded files');
      escape();
      expect(screen.queryByTestId('anime-remove-confirm')).toBeNull();
      expect(backend.of('POST', '/characters/remove')).toHaveLength(0);
    });

    it('can be removed while the feature is off, and is not offered when there is nothing to remove', async () => {
      await renderSection(makeStatus({ enabled: false, ready: false, assets: { state: 'ready', size_bytes: 0 } }));
      expect(screen.getByRole('button', { name: 'Remove downloaded files' })).toBeTruthy();
      expect(screen.getByText('Your characters, names and corrections stay, and you can download the files again later.')).toBeTruthy();
      cleanup();
      await renderSection(OFF());
      expect(screen.queryByRole('button', { name: 'Remove downloaded files' })).toBeNull();
    });
  });

  describe('on a read-only copy of a library', () => {
    it('lets the switch, the download and the tagging work, and the two lists only be read', async () => {
      const { backend } = await renderSection(READY({
        own: OWN, names_of: [MIDORI], tagging: { state: 'idle', failed: 2 },
      }), { readOnly: true });
      expect(screen.getByText('Mina')).toBeTruthy();
      expect(screen.getByText('Mimi · Green')).toBeTruthy();
      for (const name of ['Rename Mina', 'Delete Mina', 'Edit names of Midori', 'Remove names of Midori', 'Add names']) {
        expect(screen.queryByRole('button', { name })).toBeNull();
      }
      expect(theSwitch().disabled).toBe(false);
      backend.handlers['POST /characters/tag'] = () => respond(READY({ tagging: { state: 'queued', pending: 2 } }));
      press('Try again');
      expect(await screen.findByText('Waiting to look through your pictures.')).toBeTruthy();
    });

    it('says the lists are empty because it is a copy, not how to make a character', async () => {
      await renderSection(READY(), { readOnly: true });
      expect(screen.getAllByText('Nothing here. This library is a read-only copy.')).toHaveLength(2);
      expect(screen.queryByText(/choose Add character/)).toBeNull();
    });
  });

  describe('in Chinese', () => {
    beforeEach(async () => { await i18n.changeLanguage('zh-CN'); });

    it('shows the section, the question and the lists in Chinese', async () => {
      await renderSection(OFF());
      const toggle = screen.getByRole('switch', { name: '按角色查找图片' });
      fireEvent.click(toggle);
      const confirm = screen.getByTestId('anime-enable-confirm');
      expect(confirm.textContent).toContain('要启用吗？VBLIS 会先下载 224 MB，然后在后台查看你的图片。图片不会上传到任何地方。');
      expect(within(confirm).getByRole('button', { name: '下载并启用' })).toBeTruthy();
      expect(within(confirm).getByRole('button', { name: '取消' })).toBeTruthy();
    });

    it('shows the counts, the lists and the character names in Chinese', async () => {
      await renderSection(READY({
        own: OWN,
        names_of: [MIDORI],
        tagging: { state: 'running', done: 1204, total: 16115, pending: 1, failed: 1 },
      }));
      const summary = screen.getByTestId('anime-summary');
      expect(within(summary).getByText('已找到的角色')).toBeTruthy();
      expect(within(summary).getByText('有角色的图片')).toBeTruthy();
      expect(screen.getByText('正在查看你的图片：1,204 / 16,115')).toBeTruthy();
      expect(screen.getByText('有 1 张图片无法读取。')).toBeTruthy();
      expect(screen.getByText('12 张图片')).toBeTruthy();
      expect(screen.getByText('已有 3 / 5 个示例：再添加 2 个，VBLIS 才能找出其他图片。')).toBeTruthy();
      // the character is named in the interface language
      expect(within(screen.getByTestId('anime-names')).getByText('才羽绿')).toBeTruthy();
      expect(screen.getByRole('button', { name: '编辑 才羽绿 的名字' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '重命名 Mina' })).toBeTruthy();
    });

    it('says the problems and the failures in Chinese', async () => {
      await renderSection(READY({ problem: 'newer_version' }));
      expect(screen.getByTestId('anime-problem').textContent).toBe('你的角色由更新版本的 VBLIS 保存。请更新 VBLIS 后再使用。');
    });

    it('says the refusals in Chinese', async () => {
      const { backend } = await renderSection(READY());
      backend.handlers['POST /characters/enabled'] = () => respond({ detail: 'x', code: 'not_ready' }, 409);
      fireEvent.click(screen.getByRole('switch', { name: '按角色查找图片' }));
      expect((await screen.findByRole('alert')).textContent).toBe('角色文件尚未就绪。');
    });
  });
});

describe('AnimeCharactersSection while it waits for the backend', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    resetEscapeKeyForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const RUNNING = (done) => READY({ tagging: { state: 'running', done, total: 1000, pending: 1000 - done } });
  const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const mount = async (backend) => {
    render(<AnimeCharactersSection uiTheme="modern" />);
    await advance(0);
    return backend;
  };

  it('reads once, and not again while nothing runs', async () => {
    const backend = await mount(installBackend(READY()));
    await advance(30000);
    expect(backend.gets()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('follows the tagging while it runs, shows the time left once the pace is steady, and stops at the end', async () => {
    const backend = await mount(installBackend(RUNNING(0)));
    expect(screen.queryByTestId('anime-time-left')).toBeNull();
    for (const done of [100, 200]) {
      backend.status = RUNNING(done);
      await advance(1500);
      expect(screen.queryByTestId('anime-time-left')).toBeNull();
    }
    backend.status = RUNNING(300);
    await advance(1500);
    expect(screen.getByText('Looking through your pictures: 300 of 1,000')).toBeTruthy();
    expect(screen.getByTestId('anime-time-left').textContent).toBe('About 10s left');

    backend.status = READY({ characters: 40, tagged_files: 1000 });
    await advance(1500);
    expect(screen.queryByTestId('anime-time-left')).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
    const reads = backend.gets().length;
    await advance(30000);
    expect(backend.gets()).toHaveLength(reads);
  });

  it('follows a download until its files are ready', async () => {
    const downloading = (done) => makeStatus({ ready: false, assets: { state: 'downloading', total_bytes: 100 * MIB, current_bytes: done * MIB } });
    const backend = await mount(installBackend(downloading(10)));
    expect(screen.getByText('10 MB of 100 MB')).toBeTruthy();
    backend.status = downloading(60);
    await advance(1500);
    expect(screen.getByText('60 MB of 100 MB')).toBeTruthy();
    backend.status = READY();
    await advance(1500);
    expect(screen.queryByTestId('anime-download')).toBeNull();
    expect(screen.getByTestId('anime-summary')).toBeTruthy();
    const reads = backend.gets().length;
    await advance(30000);
    expect(backend.gets()).toHaveLength(reads);
  });

  it('stops reading when the section goes away', async () => {
    const backend = await mount(installBackend(RUNNING(10)));
    await advance(1500);
    const reads = backend.gets().length;
    cleanup();
    await advance(30000);
    expect(backend.gets()).toHaveLength(reads);
    expect(vi.getTimerCount()).toBe(0);
  });
});
