import { Profiler, useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18n from '../i18n';
import { installRuntimeApi, makeRuntimeState } from '../test/runtimeFixtures';
import { RuntimeGate } from './RuntimeGate';

const variantCards = () => document.querySelectorAll('[data-variant]');
const Child = () => <div data-testid="app">the app</div>;

const renderGate = async (state) => {
  const helpers = installRuntimeApi(state);
  const view = render(<RuntimeGate><Child /></RuntimeGate>);
  await waitFor(() => expect(helpers.api.getState).toHaveBeenCalled());
  return { ...helpers, view };
};

describe('RuntimeGate without the runtime API', () => {
  beforeEach(() => { delete window.electronAPI; });
  afterEach(() => { cleanup(); delete window.electronAPI; });

  it('renders the children and nothing else', () => {
    render(<RuntimeGate><Child /></RuntimeGate>);
    expect(screen.getByTestId('app')).toBeTruthy();
    expect(screen.queryByTestId('runtime-shell')).toBeNull();
    expect(screen.queryByTestId('runtime-switching')).toBeNull();
    expect(screen.getByTestId('app').parentElement.hasAttribute('inert')).toBe(false);
  });

  it('passes through in an Electron window that has no runtime flow too', () => {
    window.electronAPI = { minimize: vi.fn() };
    render(<RuntimeGate><Child /></RuntimeGate>);
    expect(screen.getByTestId('app')).toBeTruthy();
    expect(screen.queryByTestId('runtime-shell')).toBeNull();
  });

  it('makes one commit on mount and none afterwards', async () => {
    let commits = 0;
    render(
      <Profiler id="gate" onRender={() => { commits += 1; }}>
        <RuntimeGate><Child /></RuntimeGate>
      </Profiler>
    );
    expect(commits).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(commits).toBe(1);
  });
});

describe('RuntimeGate with the runtime API', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => { cleanup(); delete window.electronAPI; localStorage.clear(); });

  it('shows a loading view until the first state arrives, then the setup screen', async () => {
    let resolve;
    const { api } = installRuntimeApi();
    api.getState.mockReturnValue(new Promise((done) => { resolve = done; }));
    render(<RuntimeGate><Child /></RuntimeGate>);
    expect(screen.getByRole('status').textContent).toContain('Starting VBLIS');
    expect(variantCards()).toHaveLength(0);
    expect(screen.queryByTestId('app')).toBeNull();
    await act(async () => { resolve(makeRuntimeState()); });
    expect(variantCards()).toHaveLength(3);
  });

  it('shows the neutral loading view, not the cards, in the phase "checking"', async () => {
    await renderGate(makeRuntimeState({ phase: 'checking' }));
    expect(await screen.findByText('Starting VBLIS…')).toBeTruthy();
    expect(variantCards()).toHaveLength(0);
    expect(screen.queryByTestId('app')).toBeNull();
  });

  it.each(['needs-setup', 'downloading', 'extracting', 'error'])('shows the setup screen in the phase "%s"', async (phase) => {
    const progress = { bytesDone: 5, bytesTotal: 10, speedBps: 1, etaSeconds: 5, step: 'download', packKind: 'engine' };
    const error = phase === 'error' ? { code: 'network', detail: '' } : null;
    await renderGate(makeRuntimeState({ phase, target: 'cpu', progress: phase === 'downloading' || phase === 'extracting' ? progress : null, error }));
    expect(await screen.findByTestId('runtime-setup')).toBeTruthy();
    expect(screen.queryByTestId('app')).toBeNull();
    expect(screen.queryByTestId('runtime-stopped')).toBeNull();
  });

  it('shows the app in the phase "running"', async () => {
    await renderGate(makeRuntimeState({ phase: 'running', variant: 'cpu' }));
    expect(await screen.findByTestId('app')).toBeTruthy();
    expect(screen.queryByTestId('runtime-shell')).toBeNull();
  });

  describe('while the engine keeps running or stops on purpose', () => {
    const progress = { bytesDone: 1, bytesTotal: 2, speedBps: 1, etaSeconds: 1, step: 'download', packKind: 'engine' };

    it('keeps the app on screen during a variant switch download', async () => {
      await renderGate(makeRuntimeState({ phase: 'downloading', variant: 'cpu', target: 'cuda', backendRunning: true, progress }));
      expect(await screen.findByTestId('app')).toBeTruthy();
      expect(screen.queryByTestId('runtime-shell')).toBeNull();
    });

    it('keeps the app on screen while the switch unpacks, until the engine stops', async () => {
      const { emit } = await renderGate(makeRuntimeState({ phase: 'extracting', variant: 'cpu', target: 'cuda', backendRunning: true, progress }));
      expect(await screen.findByTestId('app')).toBeTruthy();
      // The old engine is stopped for the last few seconds: the setup screen shows.
      act(() => emit(makeRuntimeState({ phase: 'extracting', variant: 'cpu', target: 'cuda', backendRunning: false, progress })));
      expect(screen.getByTestId('runtime-progress')).toBeTruthy();
      expect(screen.queryByTestId('app')).toBeNull();
      act(() => emit(makeRuntimeState({ phase: 'running', variant: 'cuda', backendRunning: true })));
      expect(screen.getByTestId('app')).toBeTruthy();
    });

    it('shows the setup screen during a repair (extracting, engine stopped)', async () => {
      await renderGate(makeRuntimeState({ phase: 'extracting', variant: 'cpu', target: 'cpu', backendRunning: false, progress }));
      expect(await screen.findByTestId('runtime-progress')).toBeTruthy();
      expect(screen.queryByTestId('app')).toBeNull();
    });

    it('keeps the app on screen during a restart (running, engine briefly stopped)', async () => {
      await renderGate(makeRuntimeState({ phase: 'running', variant: 'cpu', backendRunning: false }));
      expect(await screen.findByTestId('app')).toBeTruthy();
      expect(screen.queryByTestId('runtime-shell')).toBeNull();
    });

    it('keeps the app on screen after a failed switch (running with an error)', async () => {
      await renderGate(makeRuntimeState({ phase: 'running', variant: 'cpu', backendRunning: true, error: { code: 'network', detail: '' } }));
      expect(await screen.findByTestId('app')).toBeTruthy();
    });
  });

  describe('while the AI engine is switched', () => {
    const CUDA_NAME = 'PyTorch CUDA (NVIDIA GTX 16 / RTX 20 series or newer)';
    let mounts;
    function Counter() {
      const [count, setCount] = useState(0);
      useEffect(() => { mounts += 1; }, []);
      return <button type="button" data-testid="app" onClick={() => setCount(count + 1)}>clicked {count}</button>;
    }
    const renderCounter = async (state) => {
      mounts = 0;
      const helpers = installRuntimeApi(state);
      render(<RuntimeGate><Counter /></RuntimeGate>);
      await screen.findByTestId('app');
      return helpers;
    };
    const wrapper = () => screen.getByTestId('app').parentElement;

    it('covers the app that stays mounted, says what happens, and goes when the new engine runs', async () => {
      const { emit } = await renderCounter(makeRuntimeState({ phase: 'running', variant: 'cpu', backendRunning: true }));
      fireEvent.click(screen.getByTestId('app'));
      expect(screen.getByTestId('app').textContent).toBe('clicked 1');
      expect(screen.queryByTestId('runtime-switching')).toBeNull();
      expect(wrapper().hasAttribute('inert')).toBe(false);
      expect(wrapper().style.display).toBe('contents');

      act(() => emit(makeRuntimeState({ phase: 'running', variant: 'cpu', backendRunning: true, switching: { variant: 'cuda', restart: false } })));
      const layer = screen.getByTestId('runtime-switching');
      expect(layer.className).toContain('z-[95]');
      expect(layer.textContent).toContain(`Switching to ${CUDA_NAME}`);
      expect(layer.textContent).toContain('VBLIS is restarting its AI engine. This can take up to a minute. Your index is kept.');
      expect(within(layer).getByRole('status')).toBeTruthy();
      expect(layer.querySelector('.animate-spin')).toBeTruthy();
      // the app is still there, with its state, and the keyboard cannot reach it
      expect(wrapper().hasAttribute('inert')).toBe(true);
      expect(screen.getByTestId('app').textContent).toBe('clicked 1');

      // the old engine is stopped (phase extracting, backend not running): the app is not replaced by the setup screen
      act(() => emit(makeRuntimeState({ phase: 'extracting', variant: 'cpu', target: 'cuda', backendRunning: false, switching: { variant: 'cuda', restart: false } })));
      expect(screen.queryByTestId('runtime-setup')).toBeNull();
      expect(screen.queryByTestId('runtime-progress')).toBeNull();
      expect(screen.getByTestId('runtime-switching')).toBeTruthy();

      act(() => emit(makeRuntimeState({ phase: 'running', variant: 'cuda', backendRunning: true, switching: null })));
      expect(screen.queryByTestId('runtime-switching')).toBeNull();
      expect(wrapper().hasAttribute('inert')).toBe(false);
      expect(screen.getByTestId('app').textContent).toBe('clicked 1');
      expect(mounts).toBe(1);
    });

    it('has its own title for a restart of the same engine', async () => {
      const { emit } = await renderCounter(makeRuntimeState({ phase: 'running', variant: 'cpu', backendRunning: true }));
      act(() => emit(makeRuntimeState({ phase: 'running', variant: 'cpu', backendRunning: true, switching: { variant: 'cpu', restart: true } })));
      const layer = screen.getByTestId('runtime-switching');
      expect(layer.textContent).toContain('Restarting the AI engine');
      expect(layer.textContent).not.toContain('Switching to');
    });

    it('is in Chinese too', async () => {
      await i18n.changeLanguage('zh-CN');
      try {
        const { emit } = await renderCounter(makeRuntimeState({ phase: 'running', variant: 'cpu', backendRunning: true }));
        act(() => emit(makeRuntimeState({ phase: 'running', variant: 'cpu', backendRunning: true, switching: { variant: 'cuda', restart: false } })));
        expect(screen.getByTestId('runtime-switching').textContent).toContain('正在切换到 PyTorch CUDA');
        act(() => emit(makeRuntimeState({ phase: 'running', variant: 'cpu', backendRunning: true, switching: { variant: 'cpu', restart: true } })));
        expect(screen.getByTestId('runtime-switching').textContent).toContain('正在重新启动 AI 引擎');
      } finally {
        await i18n.changeLanguage('en');
      }
    });

    it('does not mount the app again when the layer goes away without a pushed running state in between', async () => {
      const { emit } = await renderCounter(makeRuntimeState({ phase: 'running', variant: 'cpu', backendRunning: true }));
      act(() => emit(makeRuntimeState({ phase: 'running', variant: 'cpu', backendRunning: true, switching: { variant: 'cuda', restart: false } })));
      act(() => emit(makeRuntimeState({ phase: 'running', variant: 'cuda', backendRunning: false, switching: null })));
      expect(screen.queryByTestId('runtime-switching')).toBeNull();
      expect(mounts).toBe(1);
    });

    it.each(['backend-exited', 'error'])('shows the screen of the phase "%s", not the layer', async (phase) => {
      const { emit } = await renderCounter(makeRuntimeState({ phase: 'running', variant: 'cpu', backendRunning: true }));
      act(() => emit(makeRuntimeState({
        phase,
        variant: 'cpu',
        backendRunning: false,
        error: { code: 'backend_exited', detail: '' },
        exit: { code: 1, logTail: [] },
        switching: { variant: 'cuda', restart: false },
      })));
      expect(screen.queryByTestId('runtime-switching')).toBeNull();
      expect(screen.queryByTestId('app')).toBeNull();
      expect(screen.getByTestId(phase === 'error' ? 'runtime-setup' : 'runtime-stopped')).toBeTruthy();
    });

    it('does not show the layer on the first install', async () => {
      await renderGate(makeRuntimeState({ phase: 'extracting', target: 'cpu', switching: null }));
      expect(await screen.findByTestId('runtime-progress')).toBeTruthy();
      expect(screen.queryByTestId('runtime-switching')).toBeNull();
    });
  });

  it('shows the stopped screen in the phase "backend-exited"', async () => {
    await renderGate(makeRuntimeState({ phase: 'backend-exited', variant: 'cpu', exit: { code: 1, logTail: ['boom'] } }));
    expect(await screen.findByTestId('runtime-stopped')).toBeTruthy();
    expect(screen.queryByTestId('app')).toBeNull();
  });

  it('follows the states the main process pushes, and unsubscribes on unmount', async () => {
    const { emit, listeners, view } = await renderGate(makeRuntimeState());
    await screen.findByTestId('runtime-setup');
    expect(listeners.size).toBe(1);

    act(() => emit(makeRuntimeState({ phase: 'downloading', target: 'cpu', progress: { bytesDone: 1, bytesTotal: 2, speedBps: 1, etaSeconds: 1, step: 'download', packKind: 'engine' } })));
    expect(screen.getByTestId('runtime-progress')).toBeTruthy();
    act(() => emit(makeRuntimeState({ phase: 'running', variant: 'cpu' })));
    expect(screen.getByTestId('app')).toBeTruthy();
    act(() => emit(makeRuntimeState({ phase: 'backend-exited', exit: { code: 3, logTail: [] } })));
    expect(screen.getByTestId('runtime-stopped')).toBeTruthy();

    view.unmount();
    expect(listeners.size).toBe(0);
  });

  it('keeps a pushed state when the older getState answer arrives later', async () => {
    let resolve;
    const { api, emit } = installRuntimeApi();
    api.getState.mockReturnValue(new Promise((done) => { resolve = done; }));
    render(<RuntimeGate><Child /></RuntimeGate>);
    act(() => emit(makeRuntimeState({ phase: 'running', variant: 'cpu' })));
    await act(async () => { resolve(makeRuntimeState({ phase: 'needs-setup' })); });
    expect(screen.getByTestId('app')).toBeTruthy();
  });

  it('stays on the loading view when getState fails, and recovers from a pushed state', async () => {
    const { api, emit } = installRuntimeApi();
    api.getState.mockRejectedValue(new Error('no'));
    render(<RuntimeGate><Child /></RuntimeGate>);
    await act(async () => {});
    expect(screen.getByRole('status')).toBeTruthy();
    act(() => emit(makeRuntimeState({ phase: 'running', variant: 'cpu' })));
    expect(screen.getByTestId('app')).toBeTruthy();
  });

  it('has window buttons that call the Electron window', async () => {
    await renderGate(makeRuntimeState());
    await screen.findByTestId('runtime-setup');
    fireEvent.click(screen.getByTitle('Minimize'));
    fireEvent.click(screen.getByTitle('Maximize'));
    fireEvent.click(screen.getByTitle('Close'));
    expect(window.electronAPI.minimize).toHaveBeenCalledTimes(1);
    expect(window.electronAPI.maximize).toHaveBeenCalledTimes(1);
    expect(window.electronAPI.close).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('runtime-title-strip').firstChild.style.WebkitAppRegion).toBe('drag');
  });

  it('renders in both UI styles', async () => {
    localStorage.setItem('ui_theme_style', 'terminal');
    await renderGate(makeRuntimeState());
    const shell = await screen.findByTestId('runtime-shell');
    expect(shell.className).toContain('terminal-theme');
    expect(shell.getAttribute('data-ui-theme')).toBe('terminal');
    expect(variantCards()).toHaveLength(3);
    cleanup();

    localStorage.setItem('ui_theme_style', 'modern');
    await renderGate(makeRuntimeState({ phase: 'backend-exited', exit: { code: 1, logTail: [] } }));
    const modern = await screen.findByTestId('runtime-shell');
    expect(modern.className).toContain('theme-modern');
    expect(modern.className).not.toContain('terminal-theme');
  });
});
