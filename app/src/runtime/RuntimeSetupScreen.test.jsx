import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18n from '../i18n';
import { installRuntimeApi, makeRuntimeState } from '../test/runtimeFixtures';
import { RuntimeSetupScreen } from './RuntimeSetupScreen';

const renderScreen = (overrides = {}) => {
  const state = makeRuntimeState(overrides);
  const helpers = installRuntimeApi(state);
  const view = render(<RuntimeSetupScreen state={state} api={helpers.api} />);
  return { ...helpers, state, view };
};

const variantCards = () => within(screen.getByRole('radiogroup', { name: 'Choose the engine for this computer' })).getAllByRole('radio');
const card = (name) => screen.getByRole('radio', { name: new RegExp(name) });

describe('RuntimeSetupScreen', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => { cleanup(); delete window.electronAPI; localStorage.clear(); });

  describe('variant cards', () => {
    it('shows the title, the sentence and the three cards with their download sizes', () => {
      renderScreen();
      expect(screen.getByRole('heading', { name: 'Set up the VBLIS AI engine' })).toBeTruthy();
      expect(screen.getByText('VBLIS needs to download its AI engine once. Your pictures stay on this computer.')).toBeTruthy();
      const cards = variantCards();
      expect(cards.map((item) => item.getAttribute('data-variant'))).toEqual(['cuda', 'dml', 'cpu']);
      expect(within(card('^PyTorch CUDA')).getByText('Download 1.86 GB')).toBeTruthy();
      expect(within(card('DirectML')).getByText('Download 150 MB')).toBeTruthy();
      expect(within(card('CPU only')).getByText('Download 226 MB')).toBeTruthy();
      expect(within(card('CPU only')).getByText(/works on every computer/i)).toBeTruthy();
    });

    it('leaves out the download line of a variant that has nothing left to download', () => {
      const state = makeRuntimeState();
      state.variants.cpu.downloadBytes = 0;
      state.variants.cpu.installed = true;
      installRuntimeApi(state);
      render(<RuntimeSetupScreen state={state} api={window.electronAPI.runtime} />);
      expect(within(card('CPU only')).queryByText(/^Download /)).toBeNull();
      expect(within(card('CPU only')).getByText(/on disk/)).toBeTruthy();
      expect(within(card('^PyTorch CUDA')).getByText('Download 1.86 GB')).toBeTruthy();
    });

    it('marks only the recommended variant and preselects it', () => {
      renderScreen();
      expect(screen.getAllByText('Recommended')).toHaveLength(1);
      expect(within(card('^PyTorch CUDA')).getByText('Recommended')).toBeTruthy();
      expect(card('^PyTorch CUDA').getAttribute('aria-checked')).toBe('true');
      expect(card('CPU only').getAttribute('aria-checked')).toBe('false');
    });

    it('lets the user pick any card and installs that one', () => {
      const { api } = renderScreen();
      fireEvent.click(card('CPU only'));
      expect(card('CPU only').getAttribute('aria-checked')).toBe('true');
      expect(card('^PyTorch CUDA').getAttribute('aria-checked')).toBe('false');
      fireEvent.click(screen.getByRole('button', { name: 'Download and install' }));
      expect(api.install).toHaveBeenCalledTimes(1);
      expect(api.install).toHaveBeenCalledWith('cpu');
    });

    it('installs the recommended variant when nothing else was picked', () => {
      const { api } = renderScreen({ recommended: { variant: 'dml', reason: 'amd', gpus: [] } });
      fireEvent.click(screen.getByRole('button', { name: 'Download and install' }));
      expect(api.install).toHaveBeenCalledWith('dml');
    });

    it('shows only the variants the build offers and falls back to the CPU one', () => {
      const state = makeRuntimeState({ recommended: { variant: 'dml', reason: 'intel_xe', gpus: [] } });
      delete state.variants.dml;
      const { api } = installRuntimeApi(state);
      render(<RuntimeSetupScreen state={state} api={api} />);
      expect(variantCards().map((item) => item.getAttribute('data-variant'))).toEqual(['cuda', 'cpu']);
      expect(screen.queryByText('Recommended')).toBeNull();
      expect(card('CPU only').getAttribute('aria-checked')).toBe('true');
      fireEvent.click(screen.getByRole('button', { name: 'Download and install' }));
      expect(api.install).toHaveBeenCalledWith('cpu');
    });

    it('shows which variants are installed', () => {
      const state = makeRuntimeState();
      state.variants.cpu.installed = true;
      installRuntimeApi(state);
      render(<RuntimeSetupScreen state={state} api={window.electronAPI.runtime} />);
      expect(within(card('CPU only')).getByText('Installed')).toBeTruthy();
      expect(within(card('^PyTorch CUDA')).queryByText('Installed')).toBeNull();
    });

    it('says so when install fails to start', async () => {
      const { api } = renderScreen();
      api.install.mockRejectedValue(new Error('x'));
      fireEvent.click(screen.getByRole('button', { name: 'Download and install' }));
      expect((await screen.findByRole('alert')).textContent).toBe('That did not work. Try again.');
    });
  });

  describe('the reason for the recommendation', () => {
    const nvidia = { name: 'NVIDIA GeForce RTX 3060 Laptop GPU', vendor: 'nvidia', driver: '617.14', computeCapability: '8.6' };
    const cases = [
      ['nvidia_ok', 'cuda', [nvidia], 'Your NVIDIA GeForce RTX 3060 Laptop GPU and driver 617.14 support CUDA.'],
      ['nvidia_ok', 'cuda', [], 'Your NVIDIA graphics card and its driver support CUDA.'],
      ['nvidia_old_driver', 'dml', [nvidia], 'Update the NVIDIA driver to 580 or newer to use the faster PyTorch CUDA engine.'],
      ['nvidia_old_gpu', 'dml', [nvidia], 'This NVIDIA graphics card is too old'],
      ['nvidia_unknown_cc', 'cuda', [nvidia], 'the graphics card could not be checked. If VBLIS then uses the processor instead of the graphics card, choose DirectML.'],
      ['amd', 'dml', [{ name: 'AMD Radeon', vendor: 'amd' }], 'AMD graphics cards work with DirectML.'],
      ['intel_xe', 'dml', [{ name: 'Intel Iris Xe', vendor: 'intel' }], 'Intel Iris Xe and Arc graphics work with DirectML.'],
      ['intel_other', 'cpu', [{ name: 'Intel UHD', vendor: 'intel' }], 'Your graphics are probably slower than the processor'],
      ['no_gpu', 'cpu', [], 'No usable graphics card was found.'],
      ['remote', 'cpu', [], 'remote desktop session'],
      ['old_windows', 'cpu', [], 'too old for DirectML'],
    ];

    it.each(cases)('says it for %s', (reason, variant, gpus, text) => {
      renderScreen({ recommended: { variant, reason, gpus } });
      expect(screen.getByTestId('runtime-reason').textContent).toContain(text);
      expect(variantCards().find((item) => item.getAttribute('aria-checked') === 'true').getAttribute('data-variant')).toBe(variant);
    });

    it('says nothing while the machine is still being checked', () => {
      renderScreen({ recommended: { variant: 'cpu', reason: 'pending', gpus: [] } });
      expect(screen.queryByTestId('runtime-reason')).toBeNull();
    });

    it('lists the detected graphics, and says nothing about an unknown reason', () => {
      renderScreen({ recommended: { variant: 'cpu', reason: 'something_new', gpus: [{ name: 'Card A', vendor: 'x' }, { name: 'Card B', vendor: 'y' }] } });
      expect(screen.getByText('Detected graphics: Card A, Card B')).toBeTruthy();
      expect(screen.queryByTestId('runtime-reason')).toBeNull();
    });

    it('names an adapter that Chromium reports twice only once', () => {
      const iris = { name: 'Intel(R) Iris(R) Xe Graphics', vendor: 'intel' };
      renderScreen({ recommended: { variant: 'cpu', reason: 'something_new', gpus: [iris, { name: 'NVIDIA GeForce RTX 3060 Laptop GPU', vendor: 'nvidia' }, iris] } });
      expect(screen.getByText('Detected graphics: Intel(R) Iris(R) Xe Graphics, NVIDIA GeForce RTX 3060 Laptop GPU')).toBeTruthy();
    });
  });

  describe('progress', () => {
    const progress = { bytesDone: 524288000, bytesTotal: 1996488704, speedBps: 5242880, etaSeconds: 330, step: 'download', packKind: 'engine' };

    it('shows the step, the bar, the amounts, the speed and the time left', () => {
      const { api } = renderScreen({ phase: 'downloading', target: 'cuda', progress });
      expect(screen.getByText('Downloading the AI engine')).toBeTruthy();
      const bar = screen.getByRole('progressbar');
      expect(bar.getAttribute('aria-valuenow')).toBe('26');
      expect(screen.getByText('500 MB of 1.86 GB')).toBeTruthy();
      expect(screen.getByText('26%')).toBeTruthy();
      expect(screen.getByText('5 MB/s')).toBeTruthy();
      expect(screen.getByText('5m 30s left')).toBeTruthy();
      expect(screen.queryByRole('radiogroup')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(api.cancel).toHaveBeenCalledTimes(1);
    });

    it('shows the unpacking step without speed or time left', () => {
      renderScreen({ phase: 'extracting', target: 'cuda', progress: { ...progress, step: 'extract' } });
      expect(screen.getByText('Installing the AI engine (unpacking files)')).toBeTruthy();
      expect(screen.queryByText('5 MB/s')).toBeNull();
      expect(screen.queryByText(/left$/)).toBeNull();
    });

    it('shows an indeterminate bar before the first progress arrives', () => {
      renderScreen({ phase: 'downloading', target: 'cpu', progress: null });
      expect(screen.getByRole('progressbar').hasAttribute('aria-valuenow')).toBe(false);
      expect(screen.getByText('Preparing…')).toBeTruthy();
    });
  });

  describe('errors', () => {
    const cases = [
      ['network', 'The download stopped. Check your connection and try again.'],
      ['hash_mismatch', 'A downloaded file was damaged and has been deleted. Try again.'],
      ['corrupt_archive', 'A downloaded file could not be unpacked and has been deleted. Try again.'],
      ['unsafe_member', 'has unexpected content and was rejected'],
      ['too_large', 'is larger than expected and was rejected'],
      ['path_too_long', 'The folder path is too long. Move the portable folder closer to the drive root.'],
      ['marker_mismatch', 'do not match what VBLIS expects'],
      ['io_error', 'A file could not be written.'],
      ['cancelled', 'The download was cancelled.'],
      ['pack_invalid', 'The installed AI engine is damaged.'],
      ['backend_exited', 'The VBLIS engine stopped.'],
      ['python_missing', "VBLIS's Python is missing from its folder."],
      ['python_blocked', "Windows would not start VBLIS's Python."],
      ['app_control_blocked', "Windows blocked a file of VBLIS's AI engine"],
      ['something_new', 'Something went wrong (error something_new).'],
    ];

    it.each(cases)('explains %s in plain words and offers Retry', (code, text) => {
      const { api } = renderScreen({ phase: 'error', target: 'cuda', error: { code, detail: '' } });
      expect(screen.getByTestId('runtime-error').textContent).toContain(text);
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(api.retry).toHaveBeenCalledTimes(1);
      // The cards stay, so another variant can be chosen.
      expect(variantCards()).toHaveLength(3);
    });

    it('adds the Smart App Control sentence to python_blocked when it is on, and nothing otherwise', () => {
      renderScreen({ phase: 'error', target: 'cpu', error: { code: 'python_blocked', detail: 'Could not start python.exe: spawn UNKNOWN', smartAppControl: 'on' } });
      const text = screen.getByTestId('runtime-error').textContent;
      expect(text).toContain("Windows would not start VBLIS's Python.");
      expect(text).toContain('Smart App Control is on.');
      expect(text).toContain('Could not start python.exe: spawn UNKNOWN');
      cleanup();
      for (const smartAppControl of ['evaluation', 'off', undefined]) {
        renderScreen({ phase: 'error', target: 'cpu', error: { code: 'python_blocked', detail: '', smartAppControl } });
        expect(screen.getByTestId('runtime-error').textContent).not.toContain('Smart App Control');
        cleanup();
      }
    });

    it('shows the space needed, and the free space, for a full disk', () => {
      renderScreen({ phase: 'error', target: 'cuda', error: { code: 'disk_full', detail: '' }, diskFreeBytes: 3 * 1024 ** 3 });
      // download 1.86 GB + unpacked 5 GB
      expect(screen.getByTestId('runtime-error').textContent).toContain('About 6.86 GB is needed, and 3 GB is free.');
    });

    it('shows only the space needed when the free space is unknown', () => {
      renderScreen({ phase: 'error', target: 'cpu', error: { code: 'disk_full', detail: '' }, diskFreeBytes: null });
      expect(screen.getByTestId('runtime-error').textContent).toContain('About 1 GB is needed.');
    });

    it('shows the detail of an error under the message', () => {
      renderScreen({ phase: 'error', target: 'cpu', error: { code: 'io_error', detail: 'EPERM: operation not permitted' } });
      expect(screen.getByText('EPERM: operation not permitted')).toBeTruthy();
    });

    it('shows no cards for an incomplete build, only the message and Retry', () => {
      renderScreen({ phase: 'error', error: { code: 'no_manifest', detail: '' } });
      expect(screen.getByTestId('runtime-error').textContent).toContain('This build is incomplete. Download VBLIS again.');
      expect(screen.queryByRole('radiogroup')).toBeNull();
      expect(screen.queryByTestId('runtime-offline')).toBeNull();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
    });

    it('shows no error box in the phase needs-setup', () => {
      renderScreen();
      expect(screen.queryByTestId('runtime-error')).toBeNull();
    });
  });

  describe('offline or slow connection', () => {
    it('calls the API for each of the three buttons', async () => {
      const { api } = renderScreen();
      expect(screen.getByRole('heading', { name: 'Offline or slow connection?' })).toBeTruthy();

      fireEvent.click(screen.getByRole('button', { name: 'Use files I already have' }));
      expect(api.useLocalFiles).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: 'Copy download links' }));
      expect(api.copyLinks).toHaveBeenCalledTimes(1);
      expect((await screen.findByRole('status')).textContent).toBe('The download links were copied.');

      fireEvent.click(screen.getByRole('button', { name: 'Open the download page' }));
      expect(api.openDownloadPage).toHaveBeenCalledTimes(1);
    });

    it('asks for the files and links of the selected card', () => {
      const { api } = renderScreen();
      fireEvent.click(screen.getByRole('button', { name: 'Use files I already have' }));
      expect(api.useLocalFiles).toHaveBeenLastCalledWith('cuda');
      fireEvent.click(card('CPU only'));
      fireEvent.click(screen.getByRole('button', { name: 'Use files I already have' }));
      expect(api.useLocalFiles).toHaveBeenLastCalledWith('cpu');
      fireEvent.click(screen.getByRole('button', { name: 'Copy download links' }));
      expect(api.copyLinks).toHaveBeenLastCalledWith('cpu');
      fireEvent.click(card('DirectML'));
      fireEvent.click(screen.getByRole('button', { name: 'Copy download links' }));
      expect(api.copyLinks).toHaveBeenLastCalledWith('dml');
    });

    it('says so when an action fails', async () => {
      const { api } = renderScreen();
      api.copyLinks.mockResolvedValue({ success: false });
      fireEvent.click(screen.getByRole('button', { name: 'Copy download links' }));
      expect((await screen.findByRole('alert')).textContent).toBe('That did not work. Try again.');
      api.openDownloadPage.mockRejectedValue(new Error('x'));
      fireEvent.click(screen.getByRole('button', { name: 'Open the download page' }));
      await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('That did not work. Try again.'));
      expect(screen.queryByText('The download links were copied.')).toBeNull();
    });

    it('lists the parts that are still missing, with their sizes', () => {
      renderScreen({ missingParts: [{ name: 'engine-torch-cuda.tar.xz.002', size: 1048576 }, { name: 'base.tar.xz', size: 157286400 }] });
      const list = screen.getByTestId('runtime-missing');
      expect(within(list).getByText('engine-torch-cuda.tar.xz.002')).toBeTruthy();
      expect(within(list).getByText('1 MB')).toBeTruthy();
      expect(within(list).getByText('base.tar.xz')).toBeTruthy();
      expect(within(list).getByText('150 MB')).toBeTruthy();
    });

    it('lists nothing when no part is missing', () => {
      renderScreen({ missingParts: null });
      expect(screen.queryByTestId('runtime-missing')).toBeNull();
      cleanup();
      renderScreen({ missingParts: [] });
      expect(screen.queryByTestId('runtime-missing')).toBeNull();
    });
  });

  describe('download source', () => {
    const source = () => screen.getByTestId('download-source');

    it('starts on GitHub, shows where downloads come from, and saves GitHub', async () => {
      const { api } = renderScreen();
      expect(within(source()).getByRole('radio', { name: 'GitHub (default)' }).checked).toBe(true);
      expect(within(source()).queryByLabelText('Address of the mirror')).toBeNull();
      expect(within(source()).getByText('Downloads come from https://github.com/example/releases/download/v0.8.0')).toBeTruthy();
      fireEvent.click(within(source()).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(api.setDownloadSource).toHaveBeenCalledWith({ kind: 'github' }));
      expect((await within(source()).findByRole('status')).textContent).toBe('The download source was saved.');
    });

    it('saves a mirror address, trimmed', async () => {
      const { api } = renderScreen();
      fireEvent.click(within(source()).getByRole('radio', { name: 'Mirror address' }));
      const save = within(source()).getByRole('button', { name: 'Save' });
      expect(save.disabled).toBe(true);
      fireEvent.change(within(source()).getByLabelText('Address of the mirror'), { target: { value: '  https://mirror.example.com/vblis  ' } });
      expect(save.disabled).toBe(false);
      fireEvent.click(save);
      await waitFor(() => expect(api.setDownloadSource).toHaveBeenCalledWith({ kind: 'custom', url: 'https://mirror.example.com/vblis' }));
    });

    it('starts on the saved mirror', () => {
      renderScreen({ downloadSource: { kind: 'custom', url: 'https://mirror.example.com/x', baseUrl: 'https://mirror.example.com/x' } });
      expect(within(source()).getByRole('radio', { name: 'Mirror address' }).checked).toBe(true);
      expect(within(source()).getByLabelText('Address of the mirror').value).toBe('https://mirror.example.com/x');
    });

    it('shows an invalid address as such, also when Electron wraps the error', async () => {
      const { api } = renderScreen();
      fireEvent.click(within(source()).getByRole('radio', { name: 'Mirror address' }));
      fireEvent.change(within(source()).getByLabelText('Address of the mirror'), { target: { value: 'ftp://nope' } });
      api.setDownloadSource.mockRejectedValue(new Error('invalid_url'));
      fireEvent.click(within(source()).getByRole('button', { name: 'Save' }));
      expect((await within(source()).findByRole('alert')).textContent).toBe('This address is not valid. Enter an address that starts with https://.');

      // Typing again clears the message.
      fireEvent.change(within(source()).getByLabelText('Address of the mirror'), { target: { value: 'https://ok.example.com' } });
      expect(within(source()).queryByRole('alert')).toBeNull();

      api.setDownloadSource.mockRejectedValue(new Error("Error invoking remote method 'runtime:setDownloadSource': Error: invalid_url"));
      fireEvent.click(within(source()).getByRole('button', { name: 'Save' }));
      expect((await within(source()).findByRole('alert')).textContent).toContain('This address is not valid');
    });

    it('shows a resolved invalid_url answer as an invalid address', async () => {
      const { api } = renderScreen();
      fireEvent.click(within(source()).getByRole('radio', { name: 'Mirror address' }));
      fireEvent.change(within(source()).getByLabelText('Address of the mirror'), { target: { value: 'http://nope' } });
      api.setDownloadSource.mockResolvedValue({ success: false, error: 'invalid_url', detail: 'https only' });
      fireEvent.click(within(source()).getByRole('button', { name: 'Save' }));
      expect((await within(source()).findByRole('alert')).textContent).toBe('This address is not valid. Enter an address that starts with https://.');
      expect(within(source()).queryByRole('status')).toBeNull();
    });

    it('shows any other resolved failure as a general one', async () => {
      const { api } = renderScreen();
      api.setDownloadSource.mockResolvedValue({ success: false, error: 'io_error' });
      fireEvent.click(within(source()).getByRole('button', { name: 'Save' }));
      expect((await within(source()).findByRole('alert')).textContent).toBe('The download source could not be saved. Try again.');
      expect(within(source()).queryByRole('status')).toBeNull();
    });

    it('shows another failure as a general one', async () => {
      const { api } = renderScreen();
      api.setDownloadSource.mockRejectedValue(new Error('disk'));
      fireEvent.click(within(source()).getByRole('button', { name: 'Save' }));
      expect((await within(source()).findByRole('alert')).textContent).toBe('The download source could not be saved. Try again.');
    });

    it('takes a source that changed in the state', () => {
      const { view, api, state } = renderScreen();
      const next = { ...state, downloadSource: { kind: 'custom', url: 'https://other.example.com', baseUrl: 'https://other.example.com' } };
      view.rerender(<RuntimeSetupScreen state={next} api={api} />);
      expect(within(source()).getByLabelText('Address of the mirror').value).toBe('https://other.example.com');
    });
  });

  describe('proxy', () => {
    const withProxy = () => {
      const proxy = {
        get: vi.fn(() => Promise.resolve({ mode: 'system', address: null, effective: 'direct' })),
        set: vi.fn(() => Promise.resolve({ success: true, proxy: { mode: 'none', address: null, effective: 'direct' } })),
      };
      const state = makeRuntimeState();
      const helpers = installRuntimeApi(state);
      window.electronAPI.proxy = proxy;
      render(<RuntimeSetupScreen state={state} api={helpers.api} />);
      return proxy;
    };

    it('is in the offline card, under the download source, when the app has the bridge', async () => {
      const proxy = withProxy();
      const card = screen.getByTestId('runtime-offline');
      const control = await within(card).findByTestId('proxy-control');
      expect(within(control).getByRole('radiogroup', { name: 'Proxy' })).toBeTruthy();
      expect(screen.getByTestId('download-source').compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(proxy.get).toHaveBeenCalledTimes(1);
    });

    it('saves from the setup screen', async () => {
      const proxy = withProxy();
      const control = await screen.findByTestId('proxy-control');
      await waitFor(() => expect(within(control).getByRole('button', { name: 'Save' }).disabled).toBe(false));
      fireEvent.click(within(control).getByRole('radio', { name: 'No proxy' }));
      fireEvent.click(within(control).getByRole('button', { name: 'Save' }));
      expect((await within(control).findByRole('status')).textContent).toBe('Saved. The next download uses it.');
      expect(proxy.set).toHaveBeenCalledWith({ mode: 'none' });
    });

    it('is not shown without the bridge, and leaves no divider behind', () => {
      renderScreen();
      expect(screen.queryByTestId('proxy-control')).toBeNull();
      expect(screen.queryByRole('radiogroup', { name: 'Proxy' })).toBeNull();
      const card = screen.getByTestId('runtime-offline');
      expect(card.querySelectorAll('.border-t')).toHaveLength(1);
    });

    it('is not shown while the AI engine downloads, or for an incomplete build', () => {
      renderScreen({ phase: 'downloading', target: 'cpu', progress: null });
      expect(screen.queryByTestId('proxy-control')).toBeNull();
      cleanup();
      renderScreen({ phase: 'error', error: { code: 'no_manifest', detail: '' } });
      expect(screen.queryByTestId('proxy-control')).toBeNull();
    });
  });

  describe('both UI styles and both languages', () => {
    it('renders in the terminal style', () => {
      localStorage.setItem('ui_theme_style', 'terminal');
      renderScreen();
      expect(screen.getByTestId('runtime-shell').className).toContain('terminal-theme');
      expect(variantCards()).toHaveLength(3);
      expect(screen.getByRole('button', { name: 'Download and install' })).toBeTruthy();
    });

    it('renders in the modern style', () => {
      localStorage.setItem('ui_theme_style', 'modern');
      renderScreen();
      expect(screen.getByTestId('runtime-shell').className).toContain('theme-modern');
    });

    it('is in Chinese too', async () => {
      await i18n.changeLanguage('zh-CN');
      renderScreen({ phase: 'error', target: 'cuda', error: { code: 'network', detail: '' } });
      expect(screen.getByRole('heading', { name: '设置 VBLIS 的 AI 引擎' })).toBeTruthy();
      expect(screen.getByText('推荐')).toBeTruthy();
      expect(screen.getByTestId('runtime-reason').textContent).toBe('NVIDIA GeForce RTX 3060 Laptop GPU 及驱动 617.14 支持 CUDA。');
      expect(screen.getByTestId('runtime-error').textContent).toContain('下载已中断。请检查网络连接后重试。');
      expect(screen.getByRole('button', { name: '下载并安装' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '重试' })).toBeTruthy();
      await act(async () => {});
    });
  });
});
