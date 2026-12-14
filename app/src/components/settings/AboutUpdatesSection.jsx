import { useTranslation } from 'react-i18next';
import { useUpdates } from '../../hooks/updatesContext';
import { cn } from '../../utils/cn';
import { formatBytes } from '../../utils/formatters';
import { SectionTitle } from './SectionTitle';
import { errorClass, primaryButton, secondaryButton } from './serverUi';

// The schedule choices; "ask" (nothing chosen yet) shows as none selected.
const CHOICES = ['never', 'start', 'daily', 'weekly'];
const BUSY_PHASES = ['checking', 'downloading', 'installing'];

const radioClass = 'flex items-center gap-2 text-xs font-semibold text-neutral-700 dark:text-neutral-300 cursor-pointer max-sm:min-h-10';
const noteClass = 'text-[11px] text-neutral-500 dark:text-neutral-400 leading-relaxed';

const scheduleLabel = (t, choice) => {
  switch (choice) {
    case 'never': return t('updates.schedule.never');
    case 'start': return t('updates.schedule.start');
    case 'daily': return t('updates.schedule.daily');
    case 'weekly': return t('updates.schedule.weekly');
    default: return '';
  }
};

// Literal keys, so that the catalogs test sees them. An unknown code (a newer main process) gets a generic line.
const errorText = (t, code) => {
  switch (code) {
    case 'offline': return t('updates.errors.offline');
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

const formatDateTime = (value, language) => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(language);
};

// Settings -> About and updates: the version, when to check for a new one, Check now and what the last check found.
// The state and the actions come from App's useAppUpdates through UpdatesContext.
export function AboutUpdatesSection() {
  const { t, i18n } = useTranslation('settings');
  const { enabled, state, schedule, setSchedule, check, install, openReleasePage } = useUpdates();
  const { kind, phase, latest, progress, error, checkedAt } = state;

  if (!enabled) {
    return <p className={noteClass}>{t('updates.unavailable')}</p>;
  }

  const busy = BUSY_PHASES.includes(phase);
  const lastChecked = formatDateTime(checkedAt, i18n.language);
  const kindLabel = kind === 'dev' || kind === 'dry-run'
    ? t('updates.devBuild')
    : kind === 'portable' ? t('updates.portable') : '';
  const version = latest?.version ?? '';
  const percent = progress?.bytesTotal > 0
    ? Math.min(100, Math.max(0, Math.round((progress.bytesDone / progress.bytesTotal) * 100)))
    : null;
  const total = progress?.bytesTotal > 0 ? progress.bytesTotal : latest?.installerBytes;
  const available = phase === 'available' && latest;

  return (
    <div className="space-y-5" data-testid="about-updates">
      {state.version && (
        <p className="text-sm font-bold text-neutral-900 dark:text-white">
          {t('updates.version', { version: state.version })}
          {kindLabel && <span className="ml-1.5 font-semibold text-neutral-500 dark:text-neutral-400">{kindLabel}</span>}
        </p>
      )}

      <div className="space-y-2.5">
        <SectionTitle>{t('updates.schedule.label')}</SectionTitle>
        <div role="radiogroup" aria-label={t('updates.schedule.label')} className="space-y-1.5">
          {CHOICES.map((choice) => (
            <label key={choice} className={radioClass}>
              <input
                type="radio"
                name="update-schedule"
                checked={schedule === choice}
                onChange={() => setSchedule(choice)}
                className="h-4 w-4 accent-indigo-600"
              />
              {scheduleLabel(t, choice)}
            </label>
          ))}
        </div>
      </div>

      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <button type="button" onClick={check} disabled={busy} className={secondaryButton}>
            {t('updates.checkNow')}
          </button>
          {lastChecked && <span className={noteClass}>{t('updates.lastChecked', { time: lastChecked })}</span>}
        </div>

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
                className="h-2 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-neutral-800"
              >
                <div
                  className={cn('h-full rounded-full bg-indigo-600 transition-[width] duration-300', percent === null && 'w-1/3 animate-pulse')}
                  style={percent === null ? undefined : { width: `${percent}%` }}
                />
              </div>
            </div>
          )}

          {phase === 'ready' && latest && (
            <div className="space-y-2">
              <p className="text-xs font-bold text-neutral-900 dark:text-white">{t('updates.status.ready', { version })}</p>
              <button type="button" onClick={install} className={primaryButton}>{t('updates.restart')}</button>
              <p className={noteClass}>{t('updates.status.installOnClose')}</p>
            </div>
          )}

          {phase === 'installing' && <p className="text-xs font-semibold text-neutral-600 dark:text-neutral-300">{t('updates.status.installing')}</p>}

          {error && <p className={errorClass} role="alert">{errorText(t, error.code)}</p>}
        </div>

        {latest && phase !== 'checking' && (
          <button type="button" onClick={openReleasePage} className={secondaryButton}>
            {t('updates.whatsNew')}
          </button>
        )}
      </div>

      <p className={noteClass}>{t('updates.privacy')}</p>
    </div>
  );
}
