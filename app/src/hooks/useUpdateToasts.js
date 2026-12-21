import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { NOTIFIED_STORAGE_KEY } from './useAppUpdates';
import { readJson, writeJson } from '../utils/storage';

// Two toasts for app updates, through App's setToast:
//  - an update is found ('available', every kind): "What's new" opens the release notes window, where the installed
//    app also offers Update. Once per version (remembered in localStorage, so a restart does not repeat it, and a
//    cancelled or failed download that goes back to 'available' does not either);
//  - an update is downloaded and ready (installer builds): "Restart now" installs it. Not while the notes window is
//    open (`notesOpen`): it shows the same button, and the toast would cover the window's own ones.
// Errors of a check show in Settings only, so a scheduled check never interrupts with a failure.
// `updates` is what useAppUpdates returns plus showNotes (App adds it).
export const useUpdateToasts = (updates, setToast, notesOpen = false) => {
  const { t } = useTranslation('settings');
  const { enabled, state, install, showNotes } = updates;
  const readyVersionRef = useRef(null);
  const { phase } = state;
  const version = state.latest?.version ?? null;

  useEffect(() => {
    if (!enabled || !version) return;
    if (phase === 'ready') {
      if (readyVersionRef.current === version) return;
      readyVersionRef.current = version;
      if (notesOpen) return;
      setToast({
        message: t('updates.toast.ready', { version }),
        type: 'info',
        action: { label: t('updates.toast.restartNow'), onClick: install }
      });
      return;
    }
    if (phase === 'available') {
      if (readJson(NOTIFIED_STORAGE_KEY, null) === version) return;
      writeJson(NOTIFIED_STORAGE_KEY, version);
      setToast({
        message: t('updates.toast.available', { version }),
        type: 'info',
        action: { label: t('updates.toast.whatsNew'), onClick: () => showNotes() }
      });
    }
  }, [enabled, phase, version, install, showNotes, notesOpen, setToast, t]);
};
