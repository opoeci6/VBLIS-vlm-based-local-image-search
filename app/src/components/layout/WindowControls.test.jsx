import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import i18n from '../../i18n';
import { WindowControls } from './WindowControls';

describe('WindowControls', () => {
  afterEach(() => {
    cleanup();
    delete window.electronAPI;
  });

  it('calls the Electron window for minimise, maximise and close', () => {
    window.electronAPI = { minimize: vi.fn(), maximize: vi.fn(), close: vi.fn() };
    render(<WindowControls />);
    fireEvent.click(screen.getByTitle('Minimize'));
    fireEvent.click(screen.getByTitle('Maximize'));
    fireEvent.click(screen.getByTitle('Close'));
    expect(window.electronAPI.minimize).toHaveBeenCalledTimes(1);
    expect(window.electronAPI.maximize).toHaveBeenCalledTimes(1);
    expect(window.electronAPI.close).toHaveBeenCalledTimes(1);
  });

  it('does nothing without the Electron window', () => {
    delete window.electronAPI;
    render(<WindowControls />);
    expect(() => {
      fireEvent.click(screen.getByTitle('Minimize'));
      fireEvent.click(screen.getByTitle('Close'));
    }).not.toThrow();
  });

  it('is in Chinese too', async () => {
    await i18n.changeLanguage('zh-CN');
    render(<WindowControls />);
    expect(screen.getByTitle('最小化')).toBeTruthy();
    expect(screen.getByTitle('最大化')).toBeTruthy();
    expect(screen.getByTitle('关闭')).toBeTruthy();
  });
});
