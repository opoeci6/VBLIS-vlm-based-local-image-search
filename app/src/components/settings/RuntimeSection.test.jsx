import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18n from '../../i18n';
import { installRuntimeApi, makeRuntimeState } from '../../test/runtimeFixtures';
import { RuntimeSection, RuntimeSourceSection } from './RuntimeSection';

const RUNNING = {
  phase: 'running',
  variant: 'cpu',
  installedPacksBytes: 1288490188,
  recommended: { variant: 'cuda', reason: 'nvidia_ok', gpus: [] },
};

const renderSection = async (overrides = RUNNING) => {
  const helpers = installRuntimeApi(makeRuntimeState(overrides));
  render(<RuntimeSection />);
  await screen.findByText('Installed engine');
  return helpers;
};

describe('RuntimeSection', () => {
  afterEach(() => { cleanup(); delete window.electronAPI; });

  it('renders nothing without the runtime API', () => {
    delete window.electronAPI;
    const { container } = render(<RuntimeSection />);
    expect(container.innerHTML).toBe('');
    window.electronAPI = { minimize: () => {} };
    const second = render(<RuntimeSection />);
    expect(second.container.innerHTML).toBe('');
  });

  it('shows a loading line until the state arrives', async () => {
    const { api } = installRuntimeApi();
    api.getState.mockReturnValue(new Promise(() => {}));
    render(<RuntimeSection />);
    expect(screen.getByRole('status').textContent).toBe('Reading the AI engine status…');
  });

  describe('with the API', () => {
    beforeEach(() => { localStorage.clear(); });

    it('shows the installed variant and the space it takes', async () => {
      await renderSection();
      expect(screen.getByText('AI engine')).toBeTruthy();
      expect(screen.getByText('PyTorch (CPU only)')).toBeTruthy();
      expect(screen.getByText('1.2 GB')).toBeTruthy();
    });

    it('hints at the recommended variant when it differs, and not when it is the installed one', async () => {
      await renderSection();
      expect(screen.getByTestId('runtime-recommended-hint').textContent).toBe('Recommended for this computer: PyTorch CUDA (NVIDIA GTX 16 / RTX 20 series or newer).');
      cleanup();
      await renderSection({ ...RUNNING, recommended: { variant: 'cpu', reason: 'no_gpu', gpus: [] } });
      expect(screen.queryByTestId('runtime-recommended-hint')).toBeNull();
    });

    it('offers a switch to each other variant with its download size', async () => {
      await renderSection();
      expect(screen.getByRole('button', { name: 'Switch to PyTorch CUDA (NVIDIA GTX 16 / RTX 20 series or newer) (1.86 GB)' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Switch to DirectML (AMD, Intel, NVIDIA GTX 10 series or older) (150 MB)' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Switch to PyTorch \(CPU only\)/ })).toBeNull();
    });

    it('asks first, then switches; the question can be dismissed', async () => {
      const { api } = await renderSection();
      fireEvent.click(screen.getByRole('button', { name: 'Switch to PyTorch CUDA (NVIDIA GTX 16 / RTX 20 series or newer) (1.86 GB)' }));
      expect(api.switchVariant).not.toHaveBeenCalled();
      const confirm = screen.getByTestId('runtime-switch-confirm');
      expect(confirm.textContent).toContain('The AI engine restarts, and an indexing task in progress is interrupted.');
      expect(confirm.textContent).toContain('1.86 GB');

      fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByTestId('runtime-switch-confirm')).toBeNull();
      expect(api.switchVariant).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'Switch to PyTorch CUDA (NVIDIA GTX 16 / RTX 20 series or newer) (1.86 GB)' }));
      fireEvent.click(screen.getByRole('button', { name: 'Switch and restart' }));
      expect(api.switchVariant).toHaveBeenCalledTimes(1);
      expect(api.switchVariant).toHaveBeenCalledWith('cuda');
      expect(screen.queryByTestId('runtime-switch-confirm')).toBeNull();
      // The call returns before the work starts: no Done, the progress or an error says what happens.
      await waitFor(() => expect(screen.getByRole('button', { name: 'Remove unused files' }).disabled).toBe(false));
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('notes that the models are downloaded again when DirectML is involved, and not otherwise', async () => {
      const note = /downloaded again for the new engine\. Your index is kept\./;
      await renderSection();
      // CPU installed: DirectML is among the choices.
      expect(screen.getByText(note)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Switch to PyTorch CUDA (NVIDIA GTX 16 / RTX 20 series or newer) (1.86 GB)' }));
      expect(screen.queryAllByText(note)).toHaveLength(0);
      cleanup();

      // CUDA installed: the switch to DirectML says it, the switch to the CPU engine does not.
      await renderSection({ ...RUNNING, variant: 'cuda' });
      fireEvent.click(screen.getByRole('button', { name: 'Switch to PyTorch (CPU only) (226 MB)' }));
      expect(screen.getByTestId('runtime-switch-confirm').textContent).not.toMatch(note);
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      fireEvent.click(screen.getByRole('button', { name: 'Switch to DirectML (AMD, Intel, NVIDIA GTX 10 series or older) (150 MB)' }));
      expect(screen.getByTestId('runtime-switch-confirm').textContent).toMatch(note);
      cleanup();

      // DirectML installed: switching away from it says it too.
      await renderSection({ ...RUNNING, variant: 'dml' });
      fireEvent.click(screen.getByRole('button', { name: 'Switch to PyTorch (CPU only) (226 MB)' }));
      expect(screen.getByTestId('runtime-switch-confirm').textContent).toMatch(note);
    });

    it('says so when the switch fails', async () => {
      const { api } = await renderSection();
      api.switchVariant.mockRejectedValue(new Error('x'));
      fireEvent.click(screen.getByRole('button', { name: 'Switch to PyTorch CUDA (NVIDIA GTX 16 / RTX 20 series or newer) (1.86 GB)' }));
      fireEvent.click(screen.getByRole('button', { name: 'Switch and restart' }));
      expect((await screen.findByRole('alert')).textContent).toBe('That did not work. Try again.');
    });

    it('removes unused files and repairs', async () => {
      const { api } = await renderSection();
      fireEvent.click(screen.getByRole('button', { name: 'Remove unused files' }));
      expect(api.removeUnused).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Done.'));
      fireEvent.click(screen.getByRole('button', { name: 'Repair' }));
      expect(api.repair).toHaveBeenCalledTimes(1);
      // Repair says no Done either: the engine stops and the screens take over.
      await waitFor(() => expect(screen.getByRole('button', { name: 'Repair' }).disabled).toBe(false));
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('describes each button by its own hint, in one card', async () => {
      await renderSection();
      const describedBy = (name) => {
        const button = screen.getByRole('button', { name });
        return button.getAttribute('aria-describedby').split(' ').map((id) => document.getElementById(id)?.textContent).join(' ');
      };
      expect(describedBy('Remove unused files')).toBe('Deletes the engine files of the variants that are not in use.');
      expect(describedBy('Repair')).toBe('Checks the installed files and downloads damaged ones again.');
      const card = screen.getByRole('button', { name: 'Repair' }).closest('.divide-y');
      expect(card).toBe(screen.getByRole('button', { name: 'Remove unused files' }).closest('.divide-y'));
    });

    describe('a switch in progress', () => {
      const progress = { bytesDone: 524288000, bytesTotal: 1996488704, speedBps: 5242880, etaSeconds: 330, step: 'download', packKind: 'engine' };
      const SWITCHING = { ...RUNNING, phase: 'downloading', target: 'cuda', backendRunning: true, progress };

      it('shows the progress with Cancel in the section, and hides the switch buttons', async () => {
        const { api } = await renderSection(SWITCHING);
        expect(screen.getByTestId('runtime-progress')).toBeTruthy();
        expect(screen.getByText('Downloading the AI engine')).toBeTruthy();
        expect(screen.getByText('500 MB of 1.86 GB')).toBeTruthy();
        expect(screen.queryByRole('button', { name: /^Switch to / })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(api.cancel).toHaveBeenCalledTimes(1);
      });

      it('disables Remove unused files and Repair meanwhile', async () => {
        await renderSection(SWITCHING);
        expect(screen.getByRole('button', { name: 'Remove unused files' }).disabled).toBe(true);
        expect(screen.getByRole('button', { name: 'Repair' }).disabled).toBe(true);
      });

      it('shows the unpacking step too', async () => {
        await renderSection({ ...SWITCHING, phase: 'extracting', progress: { ...progress, step: 'extract' } });
        expect(screen.getByText('Installing the AI engine (unpacking files)')).toBeTruthy();
        expect(screen.queryByRole('button', { name: /^Switch to / })).toBeNull();
      });

      it('follows the pushed states and brings the buttons back at the end', async () => {
        const { emit } = await renderSection(SWITCHING);
        act(() => emit(makeRuntimeState({ ...RUNNING, variant: 'cuda', phase: 'running', backendRunning: true })));
        expect(screen.queryByTestId('runtime-progress')).toBeNull();
        expect(screen.getByRole('button', { name: /^Switch to PyTorch \(CPU only\)/ })).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Repair' }).disabled).toBe(false);
      });

      it('shows no progress when only the engine is restarting', async () => {
        await renderSection({ ...RUNNING, backendRunning: false });
        expect(screen.queryByTestId('runtime-progress')).toBeNull();
        expect(screen.getByRole('button', { name: 'Repair' }).disabled).toBe(false);
      });
    });

    describe('a failed switch', () => {
      it('shows the error of a running state in the rose alert, with its detail', async () => {
        await renderSection({ ...RUNNING, backendRunning: true, error: { code: 'hash_mismatch', detail: 'engine.tar.xz' } });
        const box = screen.getByTestId('runtime-error');
        expect(box.getAttribute('role')).toBe('alert');
        expect(box.className).toContain('rose');
        expect(box.textContent).toContain('A downloaded file was damaged and has been deleted. Try again.');
        expect(box.textContent).toContain('engine.tar.xz');
        // The buttons stay, so the user can try again.
        expect(screen.getByRole('button', { name: 'Switch to PyTorch CUDA (NVIDIA GTX 16 / RTX 20 series or newer) (1.86 GB)' })).toBeTruthy();
      });

      it('shows the space needed for a full disk', async () => {
        await renderSection({ ...RUNNING, backendRunning: true, target: 'cuda', diskFreeBytes: 1024 ** 3, error: { code: 'disk_full', detail: '' } });
        expect(screen.getByTestId('runtime-error').textContent).toContain('About 6.86 GB is needed, and 1 GB is free.');
      });

      it('shows no error box without an error', async () => {
        await renderSection({ ...RUNNING, backendRunning: true, error: null });
        expect(screen.queryByTestId('runtime-error')).toBeNull();
      });
    });

    describe('a variant that is on disk already', () => {
      const ON_DISK = () => {
        const state = makeRuntimeState(RUNNING);
        state.variants.cuda.downloadBytes = 0;
        state.variants.cuda.installed = true;
        return state;
      };

      it('leaves the size out of the button and the question', async () => {
        installRuntimeApi(ON_DISK());
        render(<RuntimeSection />);
        await screen.findByText('Installed engine');
        expect(screen.queryByRole('button', { name: 'Switch to PyTorch CUDA (NVIDIA GTX 16 / RTX 20 series or newer) (0 B)' })).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Switch to PyTorch CUDA (NVIDIA GTX 16 / RTX 20 series or newer)' }));
        const confirm = screen.getByTestId('runtime-switch-confirm');
        expect(confirm.textContent).toContain('Switch to PyTorch CUDA (NVIDIA GTX 16 / RTX 20 series or newer)? The AI engine restarts, and an indexing task in progress is interrupted.');
        expect(confirm.textContent).not.toContain('downloads');
        fireEvent.click(screen.getByRole('button', { name: 'Switch and restart' }));
      });

      it('is in Chinese too', async () => {
        await i18n.changeLanguage('zh-CN');
        installRuntimeApi(ON_DISK());
        render(<RuntimeSection />);
        await screen.findByText('已安装的引擎');
        fireEvent.click(screen.getByRole('button', { name: '切换到 PyTorch CUDA（GTX 16 / RTX 20 系列及更新的 NVIDIA 显卡）' }));
        expect(screen.getByTestId('runtime-switch-confirm').textContent).toContain('切换到 PyTorch CUDA（GTX 16 / RTX 20 系列及更新的 NVIDIA 显卡）？AI 引擎将重新启动，正在进行的索引任务会被中断。');
      });
    });

    it('leaves the download source to the Downloads page, which has it as a section', async () => {
      const { api } = await renderSection();
      expect(screen.queryByTestId('download-source')).toBeNull();
      cleanup();
      render(<RuntimeSourceSection />);
      const source = await screen.findByTestId('download-source');
      expect(within(source).getByRole('heading', { name: 'AI engine download source' })).toBeTruthy();
      fireEvent.click(within(source).getByRole('radio', { name: 'Mirror address' }));
      fireEvent.change(within(source).getByLabelText('Address of the mirror'), { target: { value: 'nope' } });
      api.setDownloadSource.mockRejectedValue(new Error('invalid_url'));
      fireEvent.click(within(source).getByRole('button', { name: 'Save' }));
      expect((await within(source).findByRole('alert')).textContent).toContain('This address is not valid');
    });

    it('shows "None" when no variant is installed', async () => {
      await renderSection({ ...RUNNING, variant: null });
      expect(screen.getByText('None')).toBeTruthy();
      expect(screen.queryByTestId('runtime-recommended-hint')).toBeNull();
      expect(screen.getAllByRole('button', { name: /^Switch to / })).toHaveLength(3);
    });

    it('is in Chinese too', async () => {
      await i18n.changeLanguage('zh-CN');
      installRuntimeApi(makeRuntimeState(RUNNING));
      render(<RuntimeSection />);
      expect(await screen.findByText('已安装的引擎')).toBeTruthy();
      expect(screen.getByText('AI 引擎')).toBeTruthy();
      expect(screen.getByRole('button', { name: '切换到 PyTorch CUDA（GTX 16 / RTX 20 系列及更新的 NVIDIA 显卡）（1.86 GB）' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '切换到 PyTorch CUDA（GTX 16 / RTX 20 系列及更新的 NVIDIA 显卡）（1.86 GB）' }));
      expect(screen.getByTestId('runtime-switch-confirm').textContent).toContain('AI 引擎将重新启动');
    });
  });
});
