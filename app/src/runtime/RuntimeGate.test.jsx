import { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
