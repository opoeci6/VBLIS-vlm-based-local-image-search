import { useTranslation } from 'react-i18next';
import { RefreshCw } from 'lucide-react';
import { primaryButton, secondaryButton } from '../settings/serverUi';

// The one-time question whether VBLIS may check GitHub for new versions. A small card at the bottom-left, below every
// overlay (toast z-[100], full-size view z-[80], Characters window z-[65], Settings z-50) and clear of the
// bottom-right corner, where Back to top stands. Shown while the schedule is still 'ask'; either button settles it.
//
// App mounts it on the main page only: the packaged app's first-run setup screen (RuntimeGate) replaces App
// entirely until the AI runtime runs, so the card cannot appear over it.
// `updates` is what useAppUpdates returns.
export function UpdatePrompt({ updates }) {
  const { t } = useTranslation('settings');
  const { enabled, schedule, setSchedule, check } = updates;
  if (!enabled || schedule !== 'ask') return null;

  const chooseWeekly = () => {
    // The schedule first, then the check: the check stores the time, so the weekly rule does not ask again at once.
    setSchedule('weekly');
    check();
  };

  return (
    <section
      role="dialog"
      aria-modal="false"
      aria-labelledby="update-prompt-title"
      data-testid="update-prompt"
      className="fixed z-40 left-4 right-4 bottom-[calc(1rem+env(safe-area-inset-bottom,0px))] sm:right-auto sm:bottom-8 sm:left-6 sm:w-80 rounded-2xl border border-gray-200 dark:border-neutral-800 bg-white dark:bg-neutral-900 p-4 shadow-2xl space-y-3 text-neutral-900 dark:text-white"
    >
      <h2 id="update-prompt-title" className="flex items-center gap-2 text-sm font-bold">
        <RefreshCw className="w-4 h-4 text-indigo-500 dark:text-indigo-400" aria-hidden="true" />
        {t('updates.prompt.title')}
      </h2>
      <p className="text-xs leading-relaxed text-neutral-600 dark:text-neutral-300">{t('updates.prompt.body')}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={chooseWeekly} className={primaryButton}>{t('updates.prompt.weekly')}</button>
        <button type="button" onClick={() => setSchedule('never')} className={secondaryButton}>{t('updates.prompt.never')}</button>
      </div>
      <p className="text-[11px] text-neutral-500 dark:text-neutral-400">{t('updates.prompt.hint')}</p>
    </section>
  );
}
