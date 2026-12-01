import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { variantName } from './runtimeText';
import { cardClass, secondaryButton } from '../components/settings/serverUi';
import { cn } from '../utils/cn';
import { formatBytes, formatDuration } from '../utils/formatters';

// The progress of an install, a switch or a repair: the step, a bar, the amounts, the speed, the time left and
// Cancel. The setup screen and Settings both show it. `state` is the runtime state, `api` the runtime API.
export function RuntimeProgress({ state, api }) {
  const { t } = useTranslation('runtime');
  const progress = state.progress;
  const extracting = state.phase === 'extracting';
  const total = progress?.bytesTotal ?? 0;
  const percent = total > 0 ? Math.min(100, Math.max(0, Math.round((progress.bytesDone / total) * 100))) : null;
  const hasSpeed = Number(progress?.speedBps) > 0;
  const hasEta = Number(progress?.etaSeconds) > 0 && Number.isFinite(progress.etaSeconds);

  return (
    <div className={cn(cardClass, 'space-y-3')} data-testid="runtime-progress">
      <div className="flex items-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
        <p className="text-sm font-bold text-neutral-900 dark:text-white">
          {extracting ? t('progress.extracting') : t('progress.downloading')}
        </p>
      </div>
      {state.target && <p className="text-xs text-neutral-500 dark:text-neutral-400">{variantName(t, state.target)}</p>}
      <div
        role="progressbar"
        aria-label={t('progress.label')}
        aria-valuemin={0}
        aria-valuemax={100}
        {...(percent === null ? {} : { 'aria-valuenow': percent })}
        className="h-2.5 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-neutral-800"
      >
        <div
          className={cn('h-full rounded-full bg-indigo-600 transition-[width] duration-300', percent === null && 'w-1/3 animate-pulse')}
          style={percent === null ? undefined : { width: `${percent}%` }}
        />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs font-semibold text-neutral-600 dark:text-neutral-300">
        {progress && total > 0 ? (
          <span>{t('progress.amount', { done: formatBytes(progress.bytesDone), total: formatBytes(total) })}</span>
        ) : (
          <span>{t('progress.preparing')}</span>
        )}
        {percent !== null && <span>{percent}%</span>}
        {hasSpeed && !extracting && <span>{t('progress.speed', { speed: formatBytes(progress.speedBps) })}</span>}
        {hasEta && !extracting && <span>{t('progress.eta', { time: formatDuration(progress.etaSeconds) })}</span>}
      </div>
      <button type="button" onClick={() => api.cancel()} className={secondaryButton}>{t('progress.cancel')}</button>
    </div>
  );
}
