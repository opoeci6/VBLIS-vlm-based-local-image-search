import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import { NOTIFIED_STORAGE_KEY } from './useAppUpdates';
import { DISABLED_UPDATES } from './updatesContext';
import { useUpdateToasts } from './useUpdateToasts';

const LATEST = { version: '0.10.2', publishedAt: '2026-12-20T10:00:00Z', installerBytes: 1000, packsBytes: 0, notes: 'Notes' };
const makeState = (overrides = {}) => ({
  version: '0.10.1', kind: 'installer', phase: 'idle', latest: null, progress: null, error: null, checkedAt: null, ...overrides
});

const setup = (state, overrides = {}, notesOpen = false) => {
  const setToast = vi.fn();
  const updates = { ...DISABLED_UPDATES, enabled: true, state, install: vi.fn(), showNotes: vi.fn(), openReleasePage: vi.fn(), ...overrides };
  const view = renderHook(({ value, open }) => useUpdateToasts(value, setToast, open), { initialProps: { value: updates, open: notesOpen } });
  return { setToast, updates, rerenderWith: (next, open = notesOpen) => view.rerender({ value: { ...updates, state: next }, open }) };
};

describe('useUpdateToasts', () => {
  beforeEach(() => localStorage.clear());

  it.each(['installer', 'dry-run', 'portable', 'dev', 'server'])('toasts an available update of a %s build, with What\'s new opening the notes window', (kind) => {
    const { setToast, updates } = setup(makeState({ kind, phase: 'available', latest: LATEST }));
    expect(setToast).toHaveBeenCalledTimes(1);
    const toast = setToast.mock.calls[0][0];
    expect(toast.message).toBe('VBLIS 0.10.2 is available.');
    expect(toast.type).toBe('info');
    expect(toast.action.label).toBe("What's new");
    toast.action.onClick({ type: 'click' });
    expect(updates.showNotes).toHaveBeenCalledTimes(1);
    expect(updates.showNotes).toHaveBeenCalledWith();
    expect(updates.openReleasePage).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(NOTIFIED_STORAGE_KEY))).toBe('0.10.2');
  });

  it('toasts once per version: not on the next check, not after a cancel, not after a failed download', () => {
    const { setToast, rerenderWith } = setup(makeState({ phase: 'available', latest: LATEST }));
    rerenderWith(makeState({ phase: 'checking', latest: LATEST }));
    rerenderWith(makeState({ phase: 'available', latest: LATEST, checkedAt: 'later' }));
    rerenderWith(makeState({ phase: 'downloading', latest: LATEST, progress: { bytesDone: 1, bytesTotal: 10 } }));
    rerenderWith(makeState({ phase: 'available', latest: LATEST }));
    rerenderWith(makeState({ phase: 'downloading', latest: LATEST }));
    rerenderWith(makeState({ phase: 'available', latest: LATEST, error: { code: 'download_failed' } }));
    rerenderWith(makeState({ phase: 'available', latest: LATEST, error: { code: 'disk_full' } }));
    expect(setToast).toHaveBeenCalledTimes(1);
  });

  it('toasts a newer version again', () => {
    const { setToast, rerenderWith } = setup(makeState({ phase: 'available', latest: LATEST }));
    rerenderWith(makeState({ phase: 'available', latest: { ...LATEST, version: '0.10.3' } }));
    expect(setToast).toHaveBeenCalledTimes(2);
    expect(setToast.mock.calls[1][0].message).toBe('VBLIS 0.10.3 is available.');
  });

  it('does not toast a version a past run announced', () => {
    localStorage.setItem(NOTIFIED_STORAGE_KEY, JSON.stringify('0.10.2'));
    const { setToast } = setup(makeState({ phase: 'available', latest: LATEST }));
    expect(setToast).not.toHaveBeenCalled();
  });

  it('does not toast while an update is downloading, checking or failed to check', () => {
    const { setToast, rerenderWith } = setup(makeState({ phase: 'downloading', latest: LATEST }));
    rerenderWith(makeState({ phase: 'checking', latest: LATEST }));
    rerenderWith(makeState({ phase: 'error', error: { code: 'offline' } }));
    rerenderWith(makeState({ phase: 'idle', checkedAt: 'now' }));
    expect(setToast).not.toHaveBeenCalled();
    expect(localStorage.getItem(NOTIFIED_STORAGE_KEY)).toBeNull();
  });

  it('toasts nothing when updates are disabled', () => {
    const { setToast } = setup(makeState({ phase: 'available', latest: LATEST }), { enabled: false });
    expect(setToast).not.toHaveBeenCalled();
  });

  it('toasts a ready update once, with Restart now installing it', () => {
    const { setToast, updates, rerenderWith } = setup(makeState({ phase: 'ready', latest: LATEST }));
    expect(setToast).toHaveBeenCalledTimes(1);
    const toast = setToast.mock.calls[0][0];
    expect(toast.message).toBe('VBLIS 0.10.2 is ready to install.');
    expect(toast.action.label).toBe('Restart now');
    expect(toast.action.onClick).toBe(updates.install);
    rerenderWith(makeState({ phase: 'ready', latest: LATEST, checkedAt: 'later' }));
    expect(setToast).toHaveBeenCalledTimes(1);
  });

  it('does not toast a ready update while the notes window is open, nor after it closes: the window says it', () => {
    const { setToast, rerenderWith } = setup(makeState({ phase: 'downloading', latest: LATEST }), {}, true);
    rerenderWith(makeState({ phase: 'ready', latest: LATEST }));
    rerenderWith(makeState({ phase: 'ready', latest: LATEST }), false);
    expect(setToast).not.toHaveBeenCalled();
  });

  it('toasts that an update is available and then that it is ready, as the user goes through Update', () => {
    const { setToast, rerenderWith } = setup(makeState({ phase: 'available', latest: LATEST }));
    rerenderWith(makeState({ phase: 'downloading', latest: LATEST }));
    rerenderWith(makeState({ phase: 'ready', latest: LATEST }));
    expect(setToast.mock.calls.map(([toast]) => toast.message)).toEqual(['VBLIS 0.10.2 is available.', 'VBLIS 0.10.2 is ready to install.']);
  });
});
