import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import i18n from '../../i18n';
import { DISABLED_UPDATES, UpdatesContext } from '../../hooks/updatesContext';
import { AboutUpdatesSection } from './AboutUpdatesSection';

const LATEST = { version: '0.10.2', publishedAt: '2026-12-20T10:00:00Z', installerBytes: 1572864000, packsBytes: null };
const makeState = (overrides = {}) => ({
  version: '0.10.1', kind: 'installer', phase: 'idle', latest: null, progress: null, error: null, checkedAt: null, ...overrides
});

const renderSection = (state, overrides = {}) => {
  const updates = {
    ...DISABLED_UPDATES,
    enabled: true,
    state,
    schedule: 'ask',
    setSchedule: vi.fn(),
    check: vi.fn(),
    install: vi.fn(),
    download: vi.fn(),
    cancel: vi.fn(),
    openReleasePage: vi.fn(),
    showNotes: vi.fn(),
    ...overrides
  };
  render(<UpdatesContext.Provider value={updates}><AboutUpdatesSection /></UpdatesContext.Provider>);
  return updates;
};
const button = (name) => screen.queryByRole('button', { name });

describe('AboutUpdatesSection', () => {
  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage('en');
  });

  it('says updates are not available where there is no transport', () => {
    render(<AboutUpdatesSection />);
    expect(screen.getByText('Updates cannot be checked here.')).toBeTruthy();
    expect(button('Check now')).toBeNull();
  });

  it.each([
    ['installer', 'VBLIS 0.10.1', null],
    ['portable', 'VBLIS 0.10.1', '(portable)'],
    ['dev', 'VBLIS 0.10.1', '(development build)'],
    ['dry-run', 'VBLIS 0.10.1', '(development build)'],
    ['server', 'VBLIS 0.10.1', null],
  ])('shows the version of a %s build', (kind, text, note) => {
    renderSection(makeState({ kind }));
    const line = screen.getByText(text, { exact: false });
    expect(line.textContent).toBe(note ? `${text}${note}` : text);
  });

  it('shows the schedule as radios with none selected for ask, and saves a choice', () => {
    const updates = renderSection(makeState());
    const group = screen.getByRole('radiogroup', { name: 'Check for updates' });
    const radios = screen.getAllByRole('radio');
    expect(radios.map((radio) => radio.parentElement.textContent)).toEqual(['Never', 'At every start', 'Daily', 'Weekly']);
    expect(group).toBeTruthy();
    expect(radios.some((radio) => radio.checked)).toBe(false);
    fireEvent.click(screen.getByLabelText('Daily'));
    expect(updates.setSchedule).toHaveBeenCalledWith('daily');
  });

  it('selects the saved schedule', () => {
    renderSection(makeState(), { schedule: 'start' });
    expect(screen.getByLabelText('At every start').checked).toBe(true);
    expect(screen.getByLabelText('Weekly').checked).toBe(false);
  });

  it('runs Check now, shows the last check time and the privacy note', () => {
    const updates = renderSection(makeState({ checkedAt: '2026-12-14T08:30:00Z' }));
    expect(screen.getByText(/^Last checked: /)).toBeTruthy();
    expect(screen.getByText('A check asks GitHub for the list of VBLIS releases. Nothing about your pictures or folders is sent.')).toBeTruthy();
    fireEvent.click(button('Check now'));
    expect(updates.check).toHaveBeenCalledTimes(1);
  });

  it.each(['checking', 'downloading', 'installing'])('disables Check now while %s', (phase) => {
    renderSection(makeState({ phase, latest: LATEST }));
    expect(button('Check now').disabled).toBe(true);
  });

  it('says it is up to date after a check without news, not before', () => {
    renderSection(makeState({ checkedAt: '2026-12-14T08:30:00Z' }));
    expect(screen.getByText('VBLIS is up to date.')).toBeTruthy();
    cleanup();
    renderSection(makeState());
    expect(screen.queryByText('VBLIS is up to date.')).toBeNull();
  });

  it('says checking', () => {
    renderSection(makeState({ phase: 'checking' }));
    expect(screen.getByText('Checking…')).toBeTruthy();
    expect(button("What's new")).toBeNull();
  });

  it('shows an available update with its sizes and What\'s new', () => {
    const updates = renderSection(makeState({ phase: 'available', latest: { ...LATEST, packsBytes: 2147483648 } }));
    expect(screen.getByText('VBLIS 0.10.2 is available.')).toBeTruthy();
    expect(screen.getByText('Download size: 1.46 GB')).toBeTruthy();
    expect(screen.getByText('This version also downloads 2 GB for the AI runtime when it first starts.')).toBeTruthy();
    fireEvent.click(button("What's new"));
    expect(updates.showNotes).toHaveBeenCalledTimes(1);
    expect(updates.openReleasePage).not.toHaveBeenCalled();
  });

  it('leaves out sizes that are unknown or zero', () => {
    renderSection(makeState({ phase: 'available', latest: { version: '0.10.2', installerBytes: null, packsBytes: 0 } }));
    expect(screen.queryByText(/Download size/)).toBeNull();
    expect(screen.queryByText(/AI runtime/)).toBeNull();
  });

  it('tells the portable version to download the new one', () => {
    renderSection(makeState({ kind: 'portable', phase: 'available', latest: LATEST }));
    expect(screen.getByText('The portable version does not update itself: download the new one from the release page.')).toBeTruthy();
    expect(screen.queryByText(/SERVER\.md/)).toBeNull();
  });

  it('tells the owner of a server to update it by hand', () => {
    renderSection(makeState({ kind: 'server', phase: 'available', latest: { version: '0.10.2', url: 'https://github.com/o/r' } }));
    expect(screen.getByText('Update the server by hand (see SERVER.md).')).toBeTruthy();
    expect(screen.queryByText(/portable version/)).toBeNull();
  });

  it('shows the progress of a download', () => {
    renderSection(makeState({ phase: 'downloading', latest: LATEST, progress: { bytesDone: 524288000, bytesTotal: 1572864000 } }));
    expect(screen.getByText('Downloading VBLIS 0.10.2… 500 MB of 1.46 GB')).toBeTruthy();
    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('33');
    expect(button('Restart to update')).toBeNull();
  });

  it('shows a download that has no progress yet without a percentage', () => {
    renderSection(makeState({ phase: 'downloading', latest: LATEST }));
    expect(screen.getByText('Downloading VBLIS 0.10.2… 0 B of 1.46 GB')).toBeTruthy();
    expect(screen.getByRole('progressbar').hasAttribute('aria-valuenow')).toBe(false);
  });

  it('offers Restart to update when the update is ready', () => {
    const updates = renderSection(makeState({ phase: 'ready', latest: LATEST }));
    expect(screen.getByText('VBLIS 0.10.2 is ready to install.')).toBeTruthy();
    expect(screen.getByText('Or it installs when you close VBLIS.')).toBeTruthy();
    fireEvent.click(button('Restart to update'));
    expect(updates.install).toHaveBeenCalledTimes(1);
    expect(button("What's new")).toBeTruthy();
  });

  it('says installing', () => {
    renderSection(makeState({ phase: 'installing', latest: LATEST }));
    expect(screen.getByText('Installing…')).toBeTruthy();
    expect(button('Restart to update')).toBeNull();
  });

  const ERRORS = [
    ['offline', 'Could not reach GitHub. Check your connection, or the proxy under Settings → Models and GPU, and try again.'],
    ['unavailable', 'GitHub did not answer as expected. Try again later.'],
    ['unverified', 'The update could not be verified, so it was not downloaded. Download it from the release page instead.'],
    ['no_installer', 'This release has no installer for this version. Download it from the release page.'],
    ['download_failed', 'The download failed. Choose Update to try again.'],
    ['disk_full', 'There is not enough disk space for the update. Free some space, then choose Update again.'],
    ['busy', 'VBLIS is busy with its AI runtime. Try again when that has finished.'],
    ['install_failed', 'The installer could not be started. Download the update from the release page.'],
  ];

  it.each(ERRORS)('shows the error %s without a release and without What\'s new', (code, text) => {
    renderSection(makeState({ phase: 'error', error: { code } }));
    expect(screen.getByRole('alert').textContent).toBe(text);
    expect(button("What's new")).toBeNull();
  });

  it.each(ERRORS)('shows the error %s with the release page button when the release is known', (code, text) => {
    const updates = renderSection(makeState({ phase: 'error', latest: LATEST, error: { code } }));
    expect(screen.getByRole('alert').textContent).toBe(text);
    fireEvent.click(button("What's new"));
    expect(updates.showNotes).toHaveBeenCalledTimes(1);
  });

  it('does not send the owner of a server to the proxy setting of this app when GitHub cannot be reached', () => {
    renderSection(makeState({ kind: 'server', phase: 'available', latest: { version: '0.10.2' }, error: { code: 'offline' } }));
    expect(screen.getByRole('alert').textContent).toBe('Could not reach GitHub. Check your connection and try again.');
  });

  it('shows an unknown error code as a generic line', () => {
    renderSection(makeState({ phase: 'error', error: { code: 'something_new' } }));
    expect(screen.getByRole('alert').textContent).toBe('The update check failed. Try again later.');
  });

  it('shows an error next to an available update (a server check that failed after one succeeded)', () => {
    renderSection(makeState({ kind: 'server', phase: 'available', latest: { version: '0.10.2' }, error: { code: 'offline' } }));
    expect(screen.getByText('VBLIS 0.10.2 is available.')).toBeTruthy();
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByText('VBLIS is up to date.')).toBeNull();
  });

  it('is in Chinese when the language is', async () => {
    await i18n.changeLanguage('zh-CN');
    const updates = renderSection(makeState({ kind: 'portable', phase: 'available', latest: { ...LATEST, packsBytes: 1073741824 }, error: { code: 'unverified' } }));
    expect(screen.getByText('VBLIS 0.10.2 已发布。')).toBeTruthy();
    expect(screen.getByText('下载大小：1.46 GB')).toBeTruthy();
    expect(screen.getByText('首次启动时还会为 AI 运行环境下载 1 GB。')).toBeTruthy();
    expect(screen.getByText('便携版不会自动更新：请从发布页面下载新版本。')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('无法验证此更新，因此未下载。请改为从发布页面下载。');
    expect(screen.getByRole('radiogroup', { name: '检查更新' })).toBeTruthy();
    expect(screen.getByLabelText('每次启动时')).toBeTruthy();
    fireEvent.click(button('更新内容'));
    expect(updates.showNotes).toHaveBeenCalledTimes(1);
    expect(button('立即检查')).toBeTruthy();
    expect(screen.getByText('（便携版）')).toBeTruthy();
  });

  it('shows the progress and the ready text in Chinese', async () => {
    await i18n.changeLanguage('zh-CN');
    renderSection(makeState({ phase: 'downloading', latest: LATEST, progress: { bytesDone: 524288000, bytesTotal: 1572864000 } }));
    expect(screen.getByText('正在下载 VBLIS 0.10.2… 500 MB / 1.46 GB')).toBeTruthy();
    cleanup();
    renderSection(makeState({ phase: 'ready', latest: LATEST }));
    expect(screen.getByText('VBLIS 0.10.2 已准备好安装。')).toBeTruthy();
    expect(button('重启以更新')).toBeTruthy();
    expect(screen.getByText('或在关闭 VBLIS 时安装。')).toBeTruthy();
  });

  describe('the Update, Cancel and Restart buttons', () => {
    it.each(['installer', 'dry-run'])('offers Update for an available update of a %s build, and downloads on a click', (kind) => {
      const updates = renderSection(makeState({ kind, phase: 'available', latest: LATEST }));
      fireEvent.click(button('Update'));
      expect(updates.download).toHaveBeenCalledTimes(1);
      expect(button('Cancel')).toBeNull();
    });

    it.each(['portable', 'dev', 'server'])('offers no Update on a %s build', (kind) => {
      renderSection(makeState({ kind, phase: 'available', latest: LATEST }));
      expect(button('Update')).toBeNull();
      expect(button("What's new")).toBeTruthy();
    });

    it.each(['idle', 'checking', 'downloading', 'ready', 'installing', 'error'])('offers no Update while the phase is %s', (phase) => {
      renderSection(makeState({ phase, latest: LATEST }));
      expect(button('Update')).toBeNull();
    });

    it('keeps Update after a failed download, so a click tries again', () => {
      const updates = renderSection(makeState({ phase: 'available', latest: LATEST, error: { code: 'download_failed' } }));
      expect(screen.getByRole('alert').textContent).toBe('The download failed. Choose Update to try again.');
      fireEvent.click(button('Update'));
      expect(updates.download).toHaveBeenCalledTimes(1);
    });

    it('keeps Update when a re-check of a known update failed', () => {
      renderSection(makeState({ phase: 'available', latest: LATEST, error: { code: 'offline' } }));
      expect(button('Update')).toBeTruthy();
      expect(screen.getByRole('alert').textContent).toContain('Could not reach GitHub.');
    });

    it('offers Cancel, and only Cancel, while downloading', () => {
      const updates = renderSection(makeState({ phase: 'downloading', latest: LATEST, progress: { bytesDone: 1, bytesTotal: 10 } }));
      expect(button('Update')).toBeNull();
      fireEvent.click(button('Cancel'));
      expect(updates.cancel).toHaveBeenCalledTimes(1);
    });

    it('does not start a second download on a double click, and takes the button back when the call ends', async () => {
      let finish;
      const download = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
      renderSection(makeState({ phase: 'available', latest: LATEST }), { download });
      fireEvent.click(button('Update'));
      expect(button('Update').disabled).toBe(true);
      fireEvent.click(button('Update'));
      expect(download).toHaveBeenCalledTimes(1);
      await act(async () => { finish(); });
      expect(button('Update').disabled).toBe(false);
    });

    it('does not install twice on a double click of Restart to update', () => {
      const install = vi.fn(() => new Promise(() => {}));
      renderSection(makeState({ phase: 'ready', latest: LATEST }), { install });
      fireEvent.click(button('Restart to update'));
      fireEvent.click(button('Restart to update'));
      expect(install).toHaveBeenCalledTimes(1);
      expect(button('Restart to update').disabled).toBe(true);
    });

    it('does not cancel twice on a double click', () => {
      const cancel = vi.fn(() => new Promise(() => {}));
      renderSection(makeState({ phase: 'downloading', latest: LATEST }), { cancel });
      fireEvent.click(button('Cancel'));
      fireEvent.click(button('Cancel'));
      expect(cancel).toHaveBeenCalledTimes(1);
    });

    it('frees Update again when the phase changes, even if the call has not ended', () => {
      const updates = { ...DISABLED_UPDATES, enabled: true, schedule: 'never', download: vi.fn(() => new Promise(() => {})) };
      const view = (state) => <UpdatesContext.Provider value={{ ...updates, state }}><AboutUpdatesSection /></UpdatesContext.Provider>;
      const { rerender } = render(view(makeState({ phase: 'available', latest: LATEST })));
      fireEvent.click(button('Update'));
      expect(button('Update').disabled).toBe(true);
      rerender(view(makeState({ phase: 'downloading', latest: LATEST })));
      expect(button('Update')).toBeNull();
      rerender(view(makeState({ phase: 'available', latest: LATEST })));
      expect(button('Update').disabled).toBe(false);
    });

    it('has the buttons in Chinese', async () => {
      await i18n.changeLanguage('zh-CN');
      renderSection(makeState({ phase: 'available', latest: LATEST, error: { code: 'download_failed' } }));
      expect(button('更新')).toBeTruthy();
      expect(screen.getByRole('alert').textContent).toBe('下载失败。请点击“更新”重试。');
      cleanup();
      renderSection(makeState({ phase: 'downloading', latest: LATEST }));
      expect(button('取消')).toBeTruthy();
    });

    it('says in Chinese where to look for the proxy', async () => {
      await i18n.changeLanguage('zh-CN');
      renderSection(makeState({ phase: 'error', error: { code: 'offline' } }));
      expect(screen.getByRole('alert').textContent).toBe('无法连接 GitHub。请检查网络，或“设置 → 模型与 GPU”中的代理设置，然后重试。');
    });
  });
});
