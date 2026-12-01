import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import i18n from '../i18n';
import { installRuntimeApi, makeRuntimeState } from '../test/runtimeFixtures';
import { BackendStoppedScreen } from './BackendStoppedScreen';

const renderScreen = (overrides = {}) => {
  const state = makeRuntimeState({
    phase: 'backend-exited',
    variant: 'cpu',
    exit: { code: 1, logTail: ['line one', 'Traceback (most recent call last):', 'ImportError: boom'] },
    ...overrides,
  });
  const helpers = installRuntimeApi(state);
  render(<BackendStoppedScreen state={state} api={helpers.api} />);
  return helpers;
};

describe('BackendStoppedScreen', () => {
  beforeEach(() => { localStorage.clear(); });
  afterEach(() => { cleanup(); delete window.electronAPI; localStorage.clear(); });

  it('shows the title, the exit code and the last lines of the log in a scrollable box', () => {
    renderScreen();
    expect(screen.getByRole('heading', { name: 'The VBLIS engine stopped unexpectedly' })).toBeTruthy();
    expect(screen.getByText('Exit code: 1')).toBeTruthy();
    const log = screen.getByTestId('runtime-log');
    expect(log.tagName).toBe('PRE');
    expect(log.textContent).toBe('line one\nTraceback (most recent call last):\nImportError: boom');
    expect(log.className).toContain('overflow-auto');
    expect(log.className).toContain('font-mono');
  });

  it('shows the exit code 0 and says when the log is empty', () => {
    renderScreen({ exit: { code: 0, logTail: [] } });
    expect(screen.getByText('Exit code: 0')).toBeTruthy();
    expect(screen.getByTestId('runtime-log').textContent).toBe('The log is empty.');
  });

  it('calls restart, repair and open-log-folder', () => {
    const { api } = renderScreen();
    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    expect(api.restartBackend).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Repair' }));
    expect(api.repair).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Open log folder' }));
    expect(api.openLogFolder).toHaveBeenCalledTimes(1);
  });

  it('emphasises Restart normally, and Repair when the packs are invalid', () => {
    renderScreen();
    expect(screen.getByRole('button', { name: 'Restart' }).className).toContain('bg-indigo-600');
    expect(screen.getByRole('button', { name: 'Repair' }).className).not.toContain('bg-indigo-600');
    expect(screen.queryByText(/did not pass its check/)).toBeNull();
    cleanup();

    renderScreen({ error: { code: 'pack_invalid', detail: '' }, exit: { code: 3, logTail: ['pack mismatch'] } });
    expect(screen.getByRole('button', { name: 'Repair' }).className).toContain('bg-indigo-600');
    expect(screen.getByRole('button', { name: 'Restart' }).className).not.toContain('bg-indigo-600');
    expect(screen.getByText(/did not pass its check/)).toBeTruthy();
  });

  it('says so when an action fails', async () => {
    const { api } = renderScreen();
    api.restartBackend.mockRejectedValue(new Error('x'));
    fireEvent.click(screen.getByRole('button', { name: 'Restart' }));
    expect((await screen.findByRole('alert')).textContent).toBe('That did not work. Try again.');
  });

  it('renders in the terminal style and in Chinese', async () => {
    localStorage.setItem('ui_theme_style', 'terminal');
    await i18n.changeLanguage('zh-CN');
    renderScreen();
    expect(screen.getByTestId('runtime-shell').className).toContain('terminal-theme');
    expect(screen.getByRole('heading', { name: 'VBLIS 引擎意外停止' })).toBeTruthy();
    expect(screen.getByText('退出代码：1')).toBeTruthy();
    expect(screen.getByRole('button', { name: '重新启动' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '修复' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '打开日志文件夹' })).toBeTruthy();
  });
});
