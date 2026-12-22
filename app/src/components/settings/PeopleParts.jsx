import { AlertTriangle, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ProgressBar } from './AnimeCharactersParts';
import { percentOf } from './animeCharactersText';
import { cardClass, primaryButton, secondaryButton } from './serverUi';
import { assetErrorText } from '../../utils/backendText';
import { formatBytes, formatDuration, formatNumber } from '../../utils/formatters';
import { cn } from '../../utils/cn';

const textClass = 'text-xs text-neutral-700 dark:text-neutral-300';
const subtleClass = 'text-[11px] text-neutral-500 dark:text-neutral-400';

// A red box for something that went wrong, or an amber one for something to know about.
export function AlertBox({ tone = 'error', message, detail, testId }) {
  const warning = tone === 'warning';
  return (
    <div
      className={cn(
        'flex items-start gap-2.5 border rounded-xl p-3',
        warning
          ? 'border-amber-300 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-950/20'
          : 'border-rose-300 dark:border-rose-500/30 bg-rose-50/80 dark:bg-rose-950/30'
      )}
      role="alert"
      data-testid={testId}
    >
      <AlertTriangle className={cn('w-4 h-4 mt-0.5 flex-shrink-0', warning ? 'text-amber-600 dark:text-amber-400' : 'text-rose-600 dark:text-rose-400')} aria-hidden="true" />
      <div className="min-w-0 space-y-1">
        <p className={cn('text-xs font-semibold', warning ? 'text-amber-800 dark:text-amber-300' : 'text-rose-700 dark:text-rose-300')}>{message}</p>
        {detail && <p className="font-mono text-[11px] text-neutral-500 dark:text-neutral-400 break-all">{detail}</p>}
      </div>
    </div>
  );
}

// Where the download is: the step, a bar, the amounts, the speed and the time left, and Cancel.
export function DownloadCard({ assets, isBusy, onCancel }) {
  const { t } = useTranslation('settings');
  const total = Number(assets.total_bytes) || 0;
  const done = Number(assets.current_bytes) || 0;
  const percent = percentOf(done, total);
  const hasSpeed = Number(assets.speed) > 0;
  const hasEta = Number(assets.eta) > 0 && Number.isFinite(Number(assets.eta));
  return (
    <div className={cn(cardClass, 'space-y-3')} data-testid="people-download">
      <div className="flex items-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
        <p className="text-sm font-bold text-neutral-900 dark:text-white">{t('people.download.title')}</p>
      </div>
      <ProgressBar percent={percent} label={t('people.download.progressLabel')} />
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs font-semibold text-neutral-600 dark:text-neutral-300">
        {total > 0 ? (
          <span>{t('people.download.amount', { done: formatBytes(done), total: formatBytes(total) })}</span>
        ) : (
          <span>{t('people.download.preparing')}</span>
        )}
        {percent !== null && <span>{percent}%</span>}
        {hasSpeed && <span>{t('people.download.speed', { speed: formatBytes(Number(assets.speed)) })}</span>}
        {hasEta && <span>{t('people.download.eta', { time: formatDuration(Number(assets.eta)) })}</span>}
      </div>
      <button type="button" onClick={onCancel} disabled={isBusy} className={secondaryButton}>{t('common:cancel')}</button>
    </div>
  );
}

// The files are not there: what a failed or cancelled download left behind (the detail of a failure in small
// print) and a button to try again, or just the button when nothing was tried yet.
export function MissingFiles({ assets, isBusy, onDownload }) {
  const { t } = useTranslation('settings');
  const failed = assets.error === 'failed' || assets.error === 'cancelled';
  const detail = assets.error === 'failed' ? assetErrorText(assets) : '';
  return (
    <div className="space-y-2.5" data-testid="people-missing">
      {failed ? (
        <AlertBox
          message={assets.error === 'cancelled' ? t('people.download.cancelled') : t('people.download.failed')}
          detail={detail}
          testId="people-download-error"
        />
      ) : (
        <p className={subtleClass}>{t('people.download.missing')}</p>
      )}
      <button type="button" onClick={onDownload} disabled={isBusy} className={primaryButton}>
        {failed ? t('common:retry') : t('people.download.start')}
      </button>
    </div>
  );
}

// The search for faces: how far VBLIS got through the photos, the time left, what is waiting or failed.
export function ScanInfo({ scan, secondsLeft, isBusy, onStart, onRetryFailed }) {
  const { t } = useTranslation('settings');
  const state = scan.state;
  const total = Number(scan.total) || 0;
  const done = Number(scan.done) || 0;
  const pending = Number(scan.pending) || 0;
  const failed = Number(scan.failed) || 0;
  const working = state === 'queued' || state === 'running';
  const resting = !working && state !== 'paused';
  // No file of what is pending can be read now (an unplugged drive, changed files): starting would do nothing.
  const unreachable = scan.reachable === false;
  return (
    <div className="space-y-2.5" data-testid="people-scan">
      {state === 'running' && (
        <div className="space-y-2">
          <p className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">
            {t('people.scan.running', { done: formatNumber(done), total: formatNumber(total) })}
          </p>
          <ProgressBar percent={percentOf(done, total)} label={t('people.scan.progressLabel')} />
          {secondsLeft > 0 && <p className={subtleClass} data-testid="people-time-left">{t('people.scan.timeLeft', { time: formatDuration(secondsLeft) })}</p>}
        </div>
      )}
      {state === 'queued' && <p className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">{t('people.scan.queued')}</p>}
      {state === 'paused' && <p className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">{t('people.scan.paused')}</p>}
      {resting && pending === 0 && total > 0 && <p className={textClass}>{t('people.scan.done')}</p>}
      {resting && pending > 0 && (
        <div className="space-y-2" data-testid={unreachable ? 'people-unreachable' : undefined}>
          {unreachable ? (
            <p className={textClass}>{t('people.scan.unreachable', { count: pending, formatted: formatNumber(pending) })}</p>
          ) : (
            <>
              <p className={textClass}>{t('people.scan.pending', { count: pending, formatted: formatNumber(pending) })}</p>
              <button type="button" onClick={onStart} disabled={isBusy} className={secondaryButton}>{t('people.scan.start')}</button>
            </>
          )}
        </div>
      )}
      {failed > 0 && (
        <div className="space-y-2" data-testid="people-failed">
          <p className={textClass}>{t('people.scan.failed', { count: failed, formatted: formatNumber(failed) })}</p>
          <button type="button" onClick={onRetryFailed} disabled={isBusy || !resting} className={secondaryButton}>
            {t('people.scan.retryFailed')}
          </button>
        </div>
      )}
    </div>
  );
}
