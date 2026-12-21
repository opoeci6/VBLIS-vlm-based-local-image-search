import { useTranslation } from 'react-i18next';
import { useUpdates } from '../../hooks/updatesContext';
import { UpdateStatus } from '../updates/UpdateStatus';
import { SectionTitle } from './SectionTitle';
import { secondaryButton } from './serverUi';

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

const formatDateTime = (value, language) => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(language);
};

// Settings -> About and updates: the version, when to check for a new one, Check now and what the last check found.
// What an update is doing, and its Update, Cancel and Restart buttons, are UpdateStatus. The state and the actions
// come from App's useAppUpdates through UpdatesContext.
export function AboutUpdatesSection() {
  const { t, i18n } = useTranslation('settings');
  const { enabled, state, schedule, setSchedule, check, showNotes } = useUpdates();
  const { kind, phase, latest, checkedAt } = state;

  if (!enabled) {
    return <p className={noteClass}>{t('updates.unavailable')}</p>;
  }

  const busy = BUSY_PHASES.includes(phase);
  const lastChecked = formatDateTime(checkedAt, i18n.language);
  const kindLabel = kind === 'dev' || kind === 'dry-run'
    ? t('updates.devBuild')
    : kind === 'portable' ? t('updates.portable') : '';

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

        <UpdateStatus />

        {latest && phase !== 'checking' && (
          <button type="button" onClick={() => showNotes()} className={secondaryButton}>
            {t('updates.whatsNew')}
          </button>
        )}
      </div>

      <p className={noteClass}>{t('updates.privacy')}</p>
    </div>
  );
}
