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

  it.each([
    ['app_control_blocked', "Windows blocked a file of VBLIS's AI engine (an application control policy). Restart and Repair can't fix this."],
    ['python_blocked', "Windows would not start VBLIS's Python."],
    ['python_missing', "VBLIS's Python is missing from its folder."],
  ])('explains %s above the log, and keeps the three buttons', (code, text) => {
    renderScreen({ error: { code, detail: 'x' } });
    const note = screen.getByTestId('runtime-blocked');
    expect(note.textContent).toContain(text);
    expect(note.textContent).not.toContain('Smart App Control');
    // above the log box
    expect(note.compareDocumentPosition(screen.getByTestId('runtime-log')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Restart' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Repair' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open log folder' })).toBeTruthy();
  });

  it('adds the Smart App Control sentence when it is on, but not in evaluation mode', () => {
    renderScreen({ error: { code: 'app_control_blocked', detail: '', smartAppControl: 'on' } });
    expect(screen.getByTestId('runtime-blocked').textContent).toContain('Smart App Control is on.');
    expect(screen.getByTestId('runtime-blocked').textContent).toContain('Windows Security \u2192 App & browser control \u2192 Smart App Control');
    cleanup();
    renderScreen({ error: { code: 'app_control_blocked', detail: '', smartAppControl: 'evaluation' } });
    expect(screen.getByTestId('runtime-blocked').textContent).not.toContain('Smart App Control');
  });

  it('says it in Chinese too', async () => {
    await i18n.changeLanguage('zh-CN');
    try {
      renderScreen({ error: { code: 'app_control_blocked', detail: '', smartAppControl: 'on' } });
      const text = screen.getByTestId('runtime-blocked').textContent;
      expect(text).toContain('拦截了 VBLIS AI 引擎的一个文件');
      expect(text).toContain('智能应用控制已开启');
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('shows no explanation for an ordinary exit', () => {
    renderScreen({ error: { code: 'backend_exited', detail: '' } });
    expect(screen.queryByTestId('runtime-blocked')).toBeNull();
  });

  it('shows a Windows crash code or a forced stop in hex, small codes in decimal', () => {
    renderScreen({ exit: { code: 4294967295, logTail: [] } });
    expect(screen.getByText('Exit code: 0xFFFFFFFF')).toBeTruthy();
    cleanup();
    renderScreen({ exit: { code: 3221225477, logTail: [] } });
    expect(screen.getByText('Exit code: 0xC0000005')).toBeTruthy();
    cleanup();
    renderScreen({ exit: { code: -1, logTail: [] } });
    expect(screen.getByText('Exit code: 0xFFFFFFFF')).toBeTruthy();
    cleanup();
    renderScreen({ exit: { code: 3, logTail: [] } });
    expect(screen.getByText('Exit code: 3')).toBeTruthy();
  });

  it('opens the log scrolled to its end, where the newest lines are', () => {
    let scrolledTo = null;
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 480 });
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', { configurable: true, get: () => 0, set: (value) => { scrolledTo = value; } });
    try {
      renderScreen();
      expect(scrolledTo).toBe(480);
    } finally {
      delete HTMLElement.prototype.scrollHeight;
      delete HTMLElement.prototype.scrollTop;
    }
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
