import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import i18n from '../../i18n';
import { RuntimeGate } from '../../runtime/RuntimeGate';
import { installRuntimeApi, makeRuntimeState } from '../../test/runtimeFixtures';
import { SCHEDULE_STORAGE_KEY, LAST_CHECK_STORAGE_KEY, useAppUpdates } from '../../hooks/useAppUpdates';
import { UpdatePrompt } from './UpdatePrompt';

const makeUpdates = (overrides = {}) => ({
  enabled: true, schedule: 'ask', setSchedule: vi.fn(), check: vi.fn(), ...overrides
});

describe('UpdatePrompt', () => {
  afterEach(cleanup);

  it('asks once, in a small non-modal card, while the schedule is ask', () => {
    render(<UpdatePrompt updates={makeUpdates()} />);
    const card = screen.getByTestId('update-prompt');
    expect(card.getAttribute('aria-modal')).toBe('false');
    expect(card.className).toContain('z-40');
    expect(card.className).toContain('left-4');
    expect(card.className).not.toMatch(/\bright-(?!4\b)\d/);
    expect(screen.getByRole('heading', { name: 'Check for updates?' })).toBeTruthy();
    expect(screen.getByText('VBLIS can ask GitHub once a week whether a newer version is out. Nothing about your pictures or folders is sent; GitHub sees your IP address, as with any website.')).toBeTruthy();
    expect(screen.getByText('You can change this in Settings → About and updates.')).toBeTruthy();
  });

  it.each(['never', 'start', 'daily', 'weekly'])('is hidden when the schedule is %s', (schedule) => {
    render(<UpdatePrompt updates={makeUpdates({ schedule })} />);
    expect(screen.queryByTestId('update-prompt')).toBeNull();
  });

  it('is hidden when updates are disabled', () => {
    render(<UpdatePrompt updates={makeUpdates({ enabled: false })} />);
    expect(screen.queryByTestId('update-prompt')).toBeNull();
  });

  it('sets weekly and then checks', () => {
    const calls = [];
    const updates = makeUpdates({
      setSchedule: vi.fn((value) => calls.push(`schedule:${value}`)),
      check: vi.fn(() => calls.push('check'))
    });
    render(<UpdatePrompt updates={updates} />);
    fireEvent.click(screen.getByRole('button', { name: 'Check weekly' }));
    expect(calls).toEqual(['schedule:weekly', 'check']);
  });

  it('sets never on No thanks, without a check', () => {
    const updates = makeUpdates();
    render(<UpdatePrompt updates={updates} />);
    fireEvent.click(screen.getByRole('button', { name: 'No thanks' }));
    expect(updates.setSchedule).toHaveBeenCalledWith('never');
    expect(updates.check).not.toHaveBeenCalled();
  });

  it('is in Chinese when the language is', async () => {
    await i18n.changeLanguage('zh-CN');
    render(<UpdatePrompt updates={makeUpdates()} />);
    expect(screen.getByRole('heading', { name: '检查更新？' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '每周检查' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '不用了' })).toBeTruthy();
    expect(screen.getByText('可以在“设置 → 关于与更新”中更改。')).toBeTruthy();
  });
});

// The question must not appear over the first-run setup screen: RuntimeGate shows that screen instead of the app.
describe('UpdatePrompt and the first-run setup screen', () => {
  const Host = () => <UpdatePrompt updates={useAppUpdates()} />;

  beforeEach(() => { localStorage.clear(); });
  afterEach(() => { cleanup(); delete window.electronAPI; localStorage.clear(); });

  it('shows only once the app itself is on screen', async () => {
    const { emit } = installRuntimeApi(makeRuntimeState({ phase: 'needs-setup' }));
    window.electronAPI.updates = {
      getState: vi.fn(() => Promise.resolve({ version: '0.10.1', kind: 'installer', phase: 'idle', latest: null, progress: null, error: null, checkedAt: null })),
      check: vi.fn(() => Promise.resolve()),
      install: vi.fn(),
      openReleasePage: vi.fn(),
      onState: vi.fn(() => () => {})
    };
    render(<RuntimeGate><Host /></RuntimeGate>);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByTestId('update-prompt')).toBeNull();
    expect(window.electronAPI.updates.getState).not.toHaveBeenCalled();

    await act(async () => { emit(makeRuntimeState({ phase: 'running', backendRunning: true })); });
    expect(screen.getByTestId('update-prompt')).toBeTruthy();
  });

  it('does not check while the schedule is still ask, and stays gone once answered', async () => {
    installRuntimeApi(makeRuntimeState({ phase: 'running', backendRunning: true }));
    const check = vi.fn(() => Promise.resolve());
    window.electronAPI.updates = {
      getState: vi.fn(() => Promise.resolve({ version: '0.10.1', kind: 'installer', phase: 'idle', latest: null, progress: null, error: null, checkedAt: null })),
      check,
      install: vi.fn(),
      openReleasePage: vi.fn(),
      onState: vi.fn(() => () => {})
    };
    render(<RuntimeGate><Host /></RuntimeGate>);
    await act(async () => { await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });
    expect(await screen.findByTestId('update-prompt')).toBeTruthy();
    expect(check).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Check weekly' }));
    expect(screen.queryByTestId('update-prompt')).toBeNull();
    expect(JSON.parse(localStorage.getItem(SCHEDULE_STORAGE_KEY))).toBe('weekly');
    expect(localStorage.getItem(LAST_CHECK_STORAGE_KEY)).not.toBeNull();
    expect(check).toHaveBeenCalledTimes(1);
  });
});
