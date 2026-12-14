import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { NOTIFIED_STORAGE_KEY } from './useAppUpdates';
import { readJson, writeJson } from '../utils/storage';

// The kinds that find an update but do not download it: the toast points to the release page instead.
const NOTIFY_ONLY_KINDS = ['portable', 'dev', 'server'];

// Two toasts for app updates, through App's setToast:
//  - an update is downloaded and ready (installer builds): "Restart now" installs it;
//  - an update is available and nothing downloads (portable, development, server): "What's new" opens the release
//    page, once per version (remembered in localStorage, so a restart does not repeat it).
// Errors of a check show in Settings only, so a scheduled check never interrupts with a failure.
export const useUpdateToasts = (updates, setToast) => {
  const { t } = useTranslation('settings');
  const { enabled, state, install, openReleasePage } = updates;
  const readyVersionRef = useRef(null);
  const { phase, kind } = state;
  const version = state.latest?.version ?? null;

  useEffect(() => {
    if (!enabled || !version) return;
    if (phase === 'ready') {
      if (readyVersionRef.current === version) return;
      readyVersionRef.current = version;
      setToast({
        message: t('updates.toast.ready', { version }),
        type: 'info',
        action: { label: t('updates.toast.restartNow'), onClick: install }
      });
      return;
    }
    if (phase === 'available' && NOTIFY_ONLY_KINDS.includes(kind)) {
      if (readJson(NOTIFIED_STORAGE_KEY, null) === version) return;
      writeJson(NOTIFIED_STORAGE_KEY, version);
      setToast({
        message: t('updates.toast.available', { version }),
        type: 'info',
        action: { label: t('updates.toast.whatsNew'), onClick: openReleasePage }
      });
    }
  }, [enabled, phase, kind, version, install, openReleasePage, setToast, t]);
};
