import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import i18n from '../../i18n';
import { DISABLED_UPDATES, UpdatesContext } from '../../hooks/updatesContext';
import { UpdateNotesDialog } from './UpdateNotesDialog';

const NOTES = [
  'VBLIS 0.10.2 asks before it updates.',
  '',
  '## Highlights',
  '',
  '- **Update** button: nothing downloads until you choose it.',
  '  - `Cancel` stops it.',
  '- See [the release page](https://example.com/releases) and snake_case_names.',
  '',
  '1. one',
  '2. two',
  '',
  '```',
  'Get-FileHash <file>',
  '```',
  '',
  '---',
  'The end.'
].join('\n');
const LATEST = { version: '0.10.2', publishedAt: '2026-12-20T10:00:00Z', installerBytes: 1572864000, packsBytes: null, notes: NOTES };
const makeState = (overrides = {}) => ({
  version: '0.10.1', kind: 'installer', phase: 'available', latest: LATEST, progress: null, error: null, checkedAt: null, ...overrides
});

const makeUpdates = (state, overrides = {}) => ({
  ...DISABLED_UPDATES,
  enabled: true,
  state,
  download: vi.fn(),
  cancel: vi.fn(),
  install: vi.fn(),
  openReleasePage: vi.fn(),
  showNotes: vi.fn(),
  ...overrides
});

const tree = (updates, { open = true, onClose = () => {}, uiTheme = 'modern' } = {}) => (
  <UpdatesContext.Provider value={updates}>
    <UpdateNotesDialog open={open} onClose={onClose} uiTheme={uiTheme} />
  </UpdatesContext.Provider>
);

const renderDialog = (state, { overrides, ...options } = {}) => {
  const updates = makeUpdates(state, overrides);
  const onClose = options.onClose ?? vi.fn();
  const view = render(tree(updates, { ...options, onClose }));
  return { updates, onClose, ...view, rerenderWith: (next, extra = {}) => view.rerender(tree({ ...updates, state: next }, { ...options, onClose, ...extra })) };
};
const button = (name) => screen.queryByRole('button', { name });

describe('UpdateNotesDialog', () => {
  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage('en');
  });

  it('shows the title, the published date, the notes and the buttons in a labelled dialog', () => {
    renderDialog(makeState());
    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    const title = screen.getByRole('heading', { name: "What's new in VBLIS 0.10.2" });
    expect(dialog.getAttribute('aria-labelledby')).toBe(title.id);
    const date = new Date('2026-12-20T10:00:00Z').toLocaleDateString('en', { dateStyle: 'long' });
    expect(screen.getByText(`Published on ${date}`)).toBeTruthy();
    const notes = screen.getByRole('region', { name: 'Release notes' });
    expect(notes.textContent).toContain('VBLIS 0.10.2 asks before it updates.');
    expect(button('Open the release page')).toBeTruthy();
    expect(button('Close')).toBeTruthy();
  });

  it('draws the notes as headings, lists, code and a rule, and leaves the title and buttons outside the scrolling area', () => {
    renderDialog(makeState());
    const notes = screen.getByRole('region', { name: 'Release notes' });
    expect(notes.querySelector('h4').textContent).toBe('Highlights');
    expect(notes.querySelector('strong').textContent).toBe('Update');
    expect(notes.querySelectorAll('ul')).toHaveLength(2);
    expect(notes.querySelector('ul ul code').textContent).toBe('Cancel');
    expect(notes.querySelector('ol').children).toHaveLength(2);
    expect(notes.querySelector('pre').textContent).toBe('Get-FileHash <file>');
    expect(notes.querySelector('hr')).toBeTruthy();
    expect(notes.textContent).toContain('See the release page and snake_case_names.');
    expect(notes.querySelector('a')).toBeNull();
    expect(notes.contains(screen.getByRole('heading', { name: "What's new in VBLIS 0.10.2" }))).toBe(false);
    expect(notes.contains(button('Close'))).toBe(false);
    expect(notes.className).toContain('overflow-y-auto');
    expect(screen.getByRole('dialog').className).toContain('max-h-[calc(100dvh-6rem)]');
  });

  it('has a look for each theme', () => {
    const modern = renderDialog(makeState(), { uiTheme: 'modern' });
    expect(screen.getByRole('dialog').className).toContain('dark:bg-neutral-900');
    modern.unmount();
    renderDialog(makeState(), { uiTheme: 'terminal' });
    expect(screen.getByRole('dialog').className).toContain('border-white');
    expect(screen.getByRole('dialog').className).not.toContain('dark:bg-neutral-900');
  });

  it('says there are no notes when there are none', () => {
    renderDialog(makeState({ latest: { ...LATEST, notes: null } }));
    expect(screen.getByText('This release has no notes.')).toBeTruthy();
    cleanup();
    renderDialog(makeState({ latest: { ...LATEST, notes: '  \n ' } }));
    expect(screen.getByText('This release has no notes.')).toBeTruthy();
  });

  it('leaves the date out when the release has none or a wrong one', () => {
    renderDialog(makeState({ latest: { ...LATEST, publishedAt: null } }));
    expect(screen.queryByText(/^Published on/)).toBeNull();
    cleanup();
    renderDialog(makeState({ latest: { ...LATEST, publishedAt: 'not a date' } }));
    expect(screen.queryByText(/^Published on/)).toBeNull();
  });

  it('closes on Esc and on a click on the backdrop, not on a click inside', () => {
    const { onClose } = renderDialog(makeState());
    fireEvent.click(screen.getByRole('region', { name: 'Release notes' }));
    fireEvent.click(screen.getByRole('dialog'));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('dialog').parentElement);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('closes with the Close button, and opens the release page with its button', () => {
    const { onClose, updates } = renderDialog(makeState());
    fireEvent.click(button('Open the release page'));
    expect(updates.openReleasePage).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(button('Close'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders nothing while closed', () => {
    renderDialog(makeState(), { open: false });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('renders nothing when updates are disabled, and asks to be closed, as there is nothing to show', () => {
    const onClose = vi.fn();
    render(<UpdateNotesDialog open onClose={onClose} uiTheme="modern" />);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  describe('focus', () => {
    // `hideOpener`: the button that opened the window goes away with it, like the action of a toast does
    function Harness({ updates, hideOpener = false }) {
      const [open, setOpen] = useState(false);
      return (
        <UpdatesContext.Provider value={updates}>
          {!(hideOpener && open) && <button type="button" onClick={() => setOpen(true)}>Opener</button>}
          <UpdateNotesDialog open={open} onClose={() => setOpen(false)} uiTheme="modern" />
        </UpdatesContext.Provider>
      );
    }

    it('moves into the window when it opens and back to the button that had it when it closes', () => {
      render(<Harness updates={makeUpdates(makeState())} />);
      const opener = screen.getByRole('button', { name: 'Opener' });
      opener.focus();
      fireEvent.click(opener);
      expect(document.activeElement).toBe(screen.getByRole('dialog'));
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(opener);
    });

    it('does not fail when the element that had the focus is gone', () => {
      render(<Harness updates={makeUpdates(makeState())} hideOpener />);
      const opener = screen.getByRole('button', { name: 'Opener' });
      opener.focus();
      fireEvent.click(opener);
      expect(button('Opener')).toBeNull();
      fireEvent.click(button('Close'));
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  describe('what it offers', () => {
    it('offers Update on an installed build, and downloads on a click', () => {
      const { updates } = renderDialog(makeState());
      expect(screen.getByText('VBLIS 0.10.2 is available.')).toBeTruthy();
      expect(screen.getByText('Download size: 1.46 GB')).toBeTruthy();
      fireEvent.click(button('Update'));
      expect(updates.download).toHaveBeenCalledTimes(1);
    });

    it('offers Update on a dry-run build too', () => {
      renderDialog(makeState({ kind: 'dry-run' }));
      expect(button('Update')).toBeTruthy();
    });

    it('shows a failed download with Update for another try', () => {
      renderDialog(makeState({ error: { code: 'download_failed' } }));
      expect(screen.getByRole('alert').textContent).toBe('The download failed. Choose Update to try again.');
      expect(button('Update')).toBeTruthy();
    });

    it('shows the progress with Cancel while it downloads', () => {
      const { updates } = renderDialog(makeState({ phase: 'downloading', progress: { bytesDone: 524288000, bytesTotal: 1572864000 } }));
      expect(screen.getByText('Downloading VBLIS 0.10.2… 500 MB of 1.46 GB')).toBeTruthy();
      expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('33');
      expect(button('Update')).toBeNull();
      fireEvent.click(button('Cancel'));
      expect(updates.cancel).toHaveBeenCalledTimes(1);
    });

    it('offers Restart to update once it is ready, with the note about closing VBLIS', () => {
      const { updates } = renderDialog(makeState({ phase: 'ready' }));
      expect(screen.getByText('VBLIS 0.10.2 is ready to install.')).toBeTruthy();
      expect(screen.getByText('Or it installs when you close VBLIS.')).toBeTruthy();
      fireEvent.click(button('Restart to update'));
      expect(updates.install).toHaveBeenCalledTimes(1);
    });

    it('says installing', () => {
      renderDialog(makeState({ phase: 'installing' }));
      expect(screen.getByText('Installing…')).toBeTruthy();
    });

    it('tells the portable version to download the new one, without Update', () => {
      renderDialog(makeState({ kind: 'portable' }));
      expect(button('Update')).toBeNull();
      expect(screen.getByText('The portable version does not update itself: download the new one from the release page.')).toBeTruthy();
      expect(button('Open the release page')).toBeTruthy();
    });

    it('tells the owner of a server to update it by hand, without Update', () => {
      renderDialog(makeState({ kind: 'server', latest: { version: '0.10.2', url: 'https://github.com/o/r', notes: 'Notes of the server.' } }));
      expect(button('Update')).toBeNull();
      expect(screen.getByText('Update the server by hand (see SERVER.md).')).toBeTruthy();
      expect(screen.getByText('Notes of the server.')).toBeTruthy();
    });
  });

  describe('while the state changes', () => {
    it('stays open and keeps the release while a re-check runs, also when `latest` is empty for a moment', () => {
      const { rerenderWith, onClose } = renderDialog(makeState());
      rerenderWith(makeState({ phase: 'checking' }));
      expect(screen.getByText('Checking…')).toBeTruthy();
      expect(screen.getByRole('heading', { name: "What's new in VBLIS 0.10.2" })).toBeTruthy();
      rerenderWith(makeState({ phase: 'checking', latest: null }));
      expect(screen.getByRole('heading', { name: "What's new in VBLIS 0.10.2" })).toBeTruthy();
      expect(screen.getByRole('region', { name: 'Release notes' }).textContent).toContain('asks before it updates');
      expect(onClose).not.toHaveBeenCalled();
    });

    it('shows a newer release that a re-check found', () => {
      const { rerenderWith } = renderDialog(makeState());
      rerenderWith(makeState({ phase: 'checking' }));
      rerenderWith(makeState({ latest: { ...LATEST, version: '0.10.3', notes: 'Newer notes.' } }));
      expect(screen.getByRole('heading', { name: "What's new in VBLIS 0.10.3" })).toBeTruthy();
      expect(screen.getByText('Newer notes.')).toBeTruthy();
    });

    it('closes itself when a finished check says there is no update any more', () => {
      const { rerenderWith, onClose } = renderDialog(makeState());
      rerenderWith(makeState({ phase: 'checking' }));
      rerenderWith(makeState({ phase: 'idle', latest: null, checkedAt: '2026-12-21T10:00:00Z' }));
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('does not remember a release from an earlier opening', () => {
      const { rerenderWith, onClose } = renderDialog(makeState());
      rerenderWith(makeState(), { open: false });
      rerenderWith(makeState({ phase: 'checking', latest: null }), { open: true });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('goes from Update to Cancel to Restart as the state moves on', async () => {
      const { rerenderWith, updates } = renderDialog(makeState());
      fireEvent.click(button('Update'));
      expect(updates.download).toHaveBeenCalledTimes(1);
      rerenderWith(makeState({ phase: 'downloading', progress: { bytesDone: 1, bytesTotal: 10 } }));
      expect(button('Cancel')).toBeTruthy();
      rerenderWith(makeState({ phase: 'ready' }));
      expect(button('Restart to update')).toBeTruthy();
      await act(async () => {});
    });
  });

  describe('notes from the internet', () => {
    const HOSTILE = [
      '<script>window.hacked = 1</script>',
      '',
      '<img src=x onerror="window.hacked = 2">',
      '',
      '[click me](javascript:window.hacked=3) ![pic](https://evil.example/p.png) <https://evil.example/a>',
      '',
      '<a href="https://evil.example">link</a> <iframe src="https://evil.example"></iframe> <style>*{display:none}</style>',
      '',
      '- <b onclick="x()">item</b>'
    ].join('\n');

    it('makes no script, picture, link or frame out of them, and shows the text as it is', () => {
      renderDialog(makeState({ latest: { ...LATEST, notes: HOSTILE } }));
      const dialog = screen.getByRole('dialog');
      expect(dialog.querySelectorAll('script, img, a, iframe, style, b, [onclick], [onerror], [href], [src]')).toHaveLength(0);
      const text = screen.getByRole('region', { name: 'Release notes' }).textContent;
      expect(text).toContain('<script>window.hacked = 1</script>');
      expect(text).toContain('<img src=x onerror="window.hacked = 2">');
      expect(text).toContain('click me');
      expect(text).not.toContain('javascript:');
      expect(text).toContain('https://evil.example/a');
      expect(window.hacked).toBeUndefined();
    });

    it('stays quick with a text of 20000 stars', () => {
      const start = performance.now();
      renderDialog(makeState({ latest: { ...LATEST, notes: '*a '.repeat(6600) } }));
      expect(performance.now() - start).toBeLessThan(2000);
      expect(screen.getByRole('dialog')).toBeTruthy();
    });
  });

  it('is in Chinese when the language is', async () => {
    await i18n.changeLanguage('zh-CN');
    renderDialog(makeState({ phase: 'downloading', progress: { bytesDone: 1, bytesTotal: 10 } }));
    expect(screen.getByRole('heading', { name: 'VBLIS 0.10.2 更新内容' })).toBeTruthy();
    const date = new Date('2026-12-20T10:00:00Z').toLocaleDateString('zh-CN', { dateStyle: 'long' });
    expect(screen.getByText(`发布于 ${date}`)).toBeTruthy();
    expect(screen.getByRole('region', { name: '更新说明' })).toBeTruthy();
    expect(button('取消')).toBeTruthy();
    expect(button('打开发布页面')).toBeTruthy();
    expect(button('关闭')).toBeTruthy();
    cleanup();
    renderDialog(makeState({ latest: { ...LATEST, notes: null } }));
    expect(screen.getByText('此版本没有更新说明。')).toBeTruthy();
  });
});
