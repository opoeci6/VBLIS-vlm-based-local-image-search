import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useUpdates } from '../../hooks/updatesContext';
import { cn } from '../../utils/cn';
import { formatBytes } from '../../utils/formatters';
import { errorClass, primaryButton, secondaryButton } from '../settings/serverUi';

// The kinds that download and install an update themselves; the others only tell that one is out.
const SELF_UPDATING_KINDS = ['installer', 'dry-run'];

const noteClass = 'text-[11px] text-neutral-500 dark:text-neutral-400 leading-relaxed';

// Literal keys, so that the catalogs test sees them. An unknown code (a newer main process) gets a generic line.
// A server asks GitHub itself, so its owner is not told to look at the proxy of this app.
const errorText = (t, code, kind) => {
  switch (code) {
    case 'offline': return kind === 'server' ? t('updates.errors.offline') : t('updates.errors.offlineDesktop');
    case 'unavailable': return t('updates.errors.unavailable');
    case 'unverified': return t('updates.errors.unverified');
    case 'no_installer': return t('updates.errors.no_installer');
    case 'download_failed': return t('updates.errors.download_failed');
    case 'disk_full': return t('updates.errors.disk_full');
    case 'busy': return t('updates.errors.busy');
    case 'install_failed': return t('updates.errors.install_failed');
    default: return t('updates.errors.unknown');
  }
};

// What an update is doing now, and the button for the next step: Update, Cancel or Restart to update. Settings ->
// About and updates and the release notes window both show it. The state and the actions come from App's
// useAppUpdates through UpdatesContext.
export function UpdateStatus() {
  const { t } = useTranslation('settings');
  const { state, install, download, cancel } = useUpdates();
  const { kind, phase, latest, progress, error, checkedAt } = state;

  // The button that was pressed stays disabled until its call ends or the phase changes, so a double click
  // cannot start two downloads. `pressCount` counts presses: only the latest one may release the button.
  const [pressed, setPressed] = useState(null);
  const [pressedIn, setPressedIn] = useState(phase);
  const pressCount = useRef(0);
  if (pressedIn !== phase) {
    setPressedIn(phase);
    setPressed(null);
  }
  const run = (key, action) => async () => {
    pressCount.current += 1;
    const mine = pressCount.current;
    setPressed(key);
    try {
      await action();
    } finally {
      if (pressCount.current === mine) setPressed(null);
    }
  };

  const version = latest?.version ?? '';
  const percent = progress?.bytesTotal > 0
    ? Math.min(100, Math.max(0, Math.round((progress.bytesDone / progress.bytesTotal) * 100)))
    : null;
  const total = progress?.bytesTotal > 0 ? progress.bytesTotal : latest?.installerBytes;
  const available = phase === 'available' && latest;

  return (
    <div className="space-y-2" role="status" aria-live="polite">
      {phase === 'checking' && <p className="text-xs font-semibold text-neutral-600 dark:text-neutral-300">{t('updates.status.checking')}</p>}
      {phase === 'idle' && !error && checkedAt && (
        <p className="text-xs font-semibold text-neutral-600 dark:text-neutral-300">{t('updates.status.upToDate')}</p>
      )}

      {available && (
        <div className="space-y-1">
          <p className="text-xs font-bold text-neutral-900 dark:text-white">{t('updates.status.available', { version })}</p>
          {latest.installerBytes > 0 && <p className={noteClass}>{t('updates.status.downloadSize', { size: formatBytes(latest.installerBytes) })}</p>}
          {latest.packsBytes > 0 && <p className={noteClass}>{t('updates.status.packsSize', { size: formatBytes(latest.packsBytes) })}</p>}
          {kind === 'portable' && <p className={noteClass}>{t('updates.status.portableNote')}</p>}
          {kind === 'server' && <p className={noteClass}>{t('updates.status.serverNote')}</p>}
        </div>
      )}

      {phase === 'downloading' && latest && (
        <div className="space-y-1.5">
          <p className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">
            {t('updates.status.downloading', { version, done: formatBytes(progress?.bytesDone ?? 0), total: formatBytes(total ?? 0) })}
          </p>
          <div
            role="progressbar"
            aria-label={t('updates.status.downloadingLabel')}
            aria-valuemin={0}
            aria-valuemax={100}
            {...(percent === null ? {} : { 'aria-valuenow': percent })}
            className="terminal-progress-track h-2 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-neutral-800"
          >
            <div
              className={cn('terminal-progress-fill h-full rounded-full bg-indigo-600 transition-[width] duration-300', percent === null && 'w-1/3 animate-pulse')}
              style={percent === null ? undefined : { width: `${percent}%` }}
            />
          </div>
        </div>
      )}

      {phase === 'ready' && latest && (
        <p className="text-xs font-bold text-neutral-900 dark:text-white">{t('updates.status.ready', { version })}</p>
      )}

      {phase === 'installing' && <p className="text-xs font-semibold text-neutral-600 dark:text-neutral-300">{t('updates.status.installing')}</p>}

      {error && <p className={errorClass} role="alert">{errorText(t, error.code, kind)}</p>}

      {available && SELF_UPDATING_KINDS.includes(kind) && (
        <button type="button" onClick={run('update', download)} disabled={pressed === 'update'} className={primaryButton}>
          {t('updates.update')}
        </button>
      )}

      {phase === 'downloading' && (
        <button type="button" onClick={run('cancel', cancel)} disabled={pressed === 'cancel'} className={secondaryButton}>
          {t('updates.cancel')}
        </button>
      )}

      {phase === 'ready' && latest && (
        <div className="space-y-2">
          <button type="button" onClick={run('restart', install)} disabled={pressed === 'restart'} className={primaryButton}>
            {t('updates.restart')}
          </button>
          <p className={noteClass}>{t('updates.status.installOnClose')}</p>
        </div>
      )}
    </div>
  );
}
