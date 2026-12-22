import { useState } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { CharactersButton } from '../characters/CharactersButton';
import { DownloadErrorBox, UpdateNotice } from './AnimeCharactersNotices';
import { ConfirmBox, ProgressBar } from './AnimeCharactersParts';
import { percentOf, useActionError } from './animeCharactersText';
import { PermissionSwitch } from './PermissionSwitch';
import { SectionTitle } from './SectionTitle';
import { Fact, cardClass, errorClass, primaryButton, secondaryButton } from './serverUi';
import { useAnimeCharacters } from '../../hooks/useAnimeCharacters';
import { assetErrorText } from '../../utils/backendText';
import { formatBytes, formatDuration, formatNumber } from '../../utils/formatters';
import { cn } from '../../utils/cn';

const subtleClass = 'text-[11px] text-neutral-500 dark:text-neutral-400';
const NONE = Object.freeze([]);

// Where the download is: the step, a bar, the amounts, the speed and the time left, and Cancel.
function DownloadCard({ assets, isBusy, onCancel }) {
  const { t } = useTranslation('settings');
  const total = Number(assets.total_bytes) || 0;
  const done = Number(assets.current_bytes) || 0;
  const percent = percentOf(done, total);
  const hasSpeed = Number(assets.speed) > 0;
  const hasEta = Number(assets.eta) > 0 && Number.isFinite(Number(assets.eta));
  return (
    <div className={cn(cardClass, 'space-y-3')} data-testid="anime-download">
      <div className="flex items-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
        <p className="text-sm font-bold text-neutral-900 dark:text-white">{t('animeCharacters.download.title')}</p>
      </div>
      <ProgressBar percent={percent} label={t('animeCharacters.download.progressLabel')} />
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs font-semibold text-neutral-600 dark:text-neutral-300">
        {total > 0 ? (
          <span>{t('animeCharacters.download.amount', { done: formatBytes(done), total: formatBytes(total) })}</span>
        ) : (
          <span>{t('animeCharacters.download.preparing')}</span>
        )}
        {percent !== null && <span>{percent}%</span>}
        {hasSpeed && <span>{t('animeCharacters.download.speed', { speed: formatBytes(Number(assets.speed)) })}</span>}
        {hasEta && <span>{t('animeCharacters.download.eta', { time: formatDuration(Number(assets.eta)) })}</span>}
      </div>
      <button type="button" onClick={onCancel} disabled={isBusy} className={secondaryButton}>{t('common:cancel')}</button>
    </div>
  );
}

// What the download of the files left behind: a failure or a cancel (with the detail in small print) and a
// button to try again, or just the button when nothing was tried yet.
function MissingFiles({ assets, isBusy, onDownload }) {
  const { t } = useTranslation('settings');
  const failed = assets.error === 'failed' || assets.error === 'cancelled';
  return (
    <div className="space-y-2.5" data-testid="anime-missing">
      {failed ? (
        <DownloadErrorBox assets={assets} />
      ) : (
        <p className={subtleClass}>{t('animeCharacters.download.missing')}</p>
      )}
      <button type="button" onClick={onDownload} disabled={isBusy} className={primaryButton}>
        {failed ? t('common:retry') : t('animeCharacters.download.start')}
      </button>
    </div>
  );
}

// What the backend says about the file of the user's own characters, one sentence each.
const problemText = (t, code) => {
  switch (code) {
    case 'broken_file_moved': return t('animeCharacters.problem.broken_file_moved');
    case 'newer_version': return t('animeCharacters.problem.newer_version');
    case 'unavailable': return t('animeCharacters.problem.unavailable');
    default: return t('animeCharacters.problem.other');
  }
};

// The tagging: how far VBLIS got through the pictures, the time left, what is waiting or failed.
function TaggingInfo({ tagging, secondsLeft, isBusy, onStart, onRetryFailed }) {
  const { t } = useTranslation('settings');
  const state = tagging.state;
  const total = Number(tagging.total) || 0;
  const done = Number(tagging.done) || 0;
  const pending = Number(tagging.pending) || 0;
  const failed = Number(tagging.failed) || 0;
  const working = state === 'queued' || state === 'running';
  // No file of what is pending can be read now (an unplugged drive, changed files): starting would do nothing. An
  // older backend does not say, which counts as reachable.
  const unreachable = tagging.reachable === false;
  return (
    <div className="space-y-2.5" data-testid="anime-tagging">
      {state === 'running' && (
        <div className="space-y-2">
          <p className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">
            {t('animeCharacters.tagging.running', { done: formatNumber(done), total: formatNumber(total) })}
          </p>
          <ProgressBar percent={percentOf(done, total)} label={t('animeCharacters.tagging.progressLabel')} />
          {secondsLeft > 0 && <p className={subtleClass} data-testid="anime-time-left">{t('animeCharacters.tagging.timeLeft', { time: formatDuration(secondsLeft) })}</p>}
        </div>
      )}
      {state === 'queued' && <p className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">{t('animeCharacters.tagging.queued')}</p>}
      {state === 'paused' && <p className="text-xs font-semibold text-neutral-700 dark:text-neutral-300">{t('animeCharacters.tagging.paused')}</p>}
      {!working && state !== 'paused' && pending > 0 && (
        <div className="space-y-2" data-testid={unreachable ? 'anime-unreachable' : undefined}>
          {unreachable ? (
            <p className="text-xs text-neutral-700 dark:text-neutral-300">{t('animeCharacters.tagging.unreachable', { count: pending, formatted: formatNumber(pending) })}</p>
          ) : (
            <>
              <p className="text-xs text-neutral-700 dark:text-neutral-300">{t('animeCharacters.tagging.pending', { count: pending, formatted: formatNumber(pending) })}</p>
              <button type="button" onClick={onStart} disabled={isBusy} className={secondaryButton}>{t('animeCharacters.tagging.start')}</button>
            </>
          )}
        </div>
      )}
      {failed > 0 && (
        <div className="space-y-2" data-testid="anime-failed">
          <p className="text-xs text-neutral-700 dark:text-neutral-300">{t('animeCharacters.tagging.failed', { count: failed, formatted: formatNumber(failed) })}</p>
          <button type="button" onClick={onRetryFailed} disabled={isBusy || working || state === 'paused'} className={secondaryButton}>
            {t('animeCharacters.tagging.retryFailed')}
          </button>
        </div>
      )}
    </div>
  );
}

// Settings, Search, "Anime characters" (owner only; also in a browser): turns "Find pictures by
// character" on and off, downloads its files, shows how far VBLIS got through the pictures, and opens the Characters
// window (`onOpenCharacters`). See useAnimeCharacters for what is read and when.
export function AnimeCharactersSection({ uiTheme, onOpenCharacters }) {
  const { t } = useTranslation('settings');
  const api = useAnimeCharacters({ active: true });
  const { status, secondsLeft, loadFailed, isBusy } = api;
  // 'enable' | 'remove' | null: the question asked in place.
  const [confirming, setConfirming] = useState(null);
  const { error, run, clearError } = useActionError();

  if (!status) {
    return (
      <div className="space-y-4" data-testid="anime-characters">
        <SectionTitle>{t('animeCharacters.title')}</SectionTitle>
        {loadFailed ? (
          <div className="space-y-2">
            <p className={errorClass} role="alert">{t('animeCharacters.loadFailed')}</p>
            <button type="button" onClick={api.reload} className={secondaryButton}>{t('common:retry')}</button>
          </div>
        ) : (
          <p className="flex items-center gap-2 text-xs text-neutral-500" role="status">
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            {t('animeCharacters.loading')}
          </p>
        )}
      </div>
    );
  }

  const assets = status.assets ?? {};
  const enabled = status.enabled === true;
  const ready = status.ready === true;
  const unavailable = assets.state === 'unavailable';
  const downloading = assets.state === 'downloading';
  const filesReady = assets.state === 'ready';
  // Complete files that do not load (the backend reads them only while the feature is on, and says why)
  const broken = assets.state === 'broken';
  // Files are on disk, whether or not they load: they can be removed
  const hasFiles = filesReady || broken;
  // The files in use are those of an older revision; a newer one can be downloaded meanwhile
  const updateAvailable = assets.update_available === true;
  const brokenDetail = assetErrorText(assets);
  const sizeBytes = Number(assets.size_bytes) || 0;
  const tagging = status.tagging ?? {};

  const change = (action) => {
    setConfirming(null);
    return run(action);
  };
  const onSwitch = (next) => {
    clearError();
    if (!next) {
      change(() => api.setEnabled(false));
    } else if (hasFiles) {
      change(() => api.setEnabled(true));
    } else {
      setConfirming('enable');
    }
  };

  return (
    <div className="space-y-4" data-testid="anime-characters">
      <SectionTitle>{t('animeCharacters.title')}</SectionTitle>

      <div className={cardClass}>
        <PermissionSwitch
          label={t('animeCharacters.switchLabel')}
          checked={enabled}
          busy={isBusy}
          disabled={isBusy || (unavailable && !enabled)}
          onChange={onSwitch}
          uiTheme={uiTheme}
        />
        <p className={subtleClass}>{t('animeCharacters.intro')}</p>
        {unavailable && !enabled && <p className="text-xs font-medium text-neutral-600 dark:text-neutral-300">{t('animeCharacters.unavailable')}</p>}
      </div>

      {error && <p className={errorClass} role="alert">{error}</p>}

      {confirming === 'enable' && !enabled && (
        <ConfirmBox
          message={sizeBytes > 0
            ? t('animeCharacters.confirmEnable.withSize', { size: formatBytes(sizeBytes) })
            : t('animeCharacters.confirmEnable.noSize')}
          confirmLabel={t('animeCharacters.confirmEnable.button')}
          busy={isBusy}
          onConfirm={() => change(() => api.setEnabled(true))}
          onCancel={() => setConfirming(null)}
          testId="anime-enable-confirm"
        />
      )}

      {enabled && downloading && (
        <DownloadCard assets={assets} isBusy={isBusy} onCancel={() => run(() => api.cancelDownload())} />
      )}

      {enabled && !downloading && !hasFiles && !unavailable && (
        <MissingFiles assets={assets} isBusy={isBusy} onDownload={() => run(() => api.download())} />
      )}

      {enabled && filesReady && updateAvailable && (
        <UpdateNotice assets={assets} isBusy={isBusy} onUpdate={() => run(() => api.download())} />
      )}

      {enabled && broken && (
        <div className="space-y-2.5" data-testid="anime-broken-files">
          <div className="flex items-start gap-2.5 border border-rose-300 dark:border-rose-500/30 bg-rose-50/80 dark:bg-rose-950/30 rounded-xl p-3" role="alert">
            <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
            <div className="min-w-0 space-y-1">
              <p className="text-xs font-semibold text-rose-700 dark:text-rose-300">{t('animeCharacters.brokenRead')}</p>
              {brokenDetail && <p className="font-mono text-[11px] text-neutral-500 dark:text-neutral-400 break-all">{brokenDetail}</p>}
            </div>
          </div>
          <button type="button" onClick={() => run(() => api.download())} disabled={isBusy} className={primaryButton}>
            {t('animeCharacters.brokenAgain')}
          </button>
        </div>
      )}

      {enabled && filesReady && !ready && (
        <div className="flex items-start gap-2.5 border border-rose-300 dark:border-rose-500/30 bg-rose-50/80 dark:bg-rose-950/30 rounded-xl p-3" role="alert" data-testid="anime-broken-files">
          <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
          <p className="text-xs font-semibold text-rose-700 dark:text-rose-300">{t('animeCharacters.brokenFiles')}</p>
        </div>
      )}

      {enabled && status.problem && (
        <div className="flex items-start gap-2.5 border border-amber-300 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-950/20 rounded-xl p-3" role="alert" data-testid="anime-problem">
          <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
          <p className="text-xs font-semibold text-amber-800 dark:text-amber-300">{problemText(t, status.problem)}</p>
        </div>
      )}

      {enabled && ready && (
        <>
          <div className={cardClass} data-testid="anime-summary">
            <Fact label={t('animeCharacters.summary.characters')}>{formatNumber(Number(status.characters) || 0)}</Fact>
            <Fact label={t('animeCharacters.summary.pictures')}>{formatNumber(Number(status.tagged_files) || 0)}</Fact>
            <TaggingInfo
              tagging={tagging}
              secondsLeft={secondsLeft}
              isBusy={isBusy}
              onStart={() => run(() => api.tag(false))}
              onRetryFailed={() => run(() => api.tag(true))}
            />
          </div>

          <CharactersButton selected={NONE} count={Number(status.characters) || 0} onClick={onOpenCharacters} />
        </>
      )}

      {hasFiles && (
        <div className="space-y-2" data-testid="anime-files">
          {confirming === 'remove' ? (
            <ConfirmBox
              danger
              message={t('animeCharacters.files.confirm')}
              confirmLabel={t('animeCharacters.files.confirmYes')}
              busy={isBusy}
              onConfirm={() => change(() => api.removeFiles())}
              onCancel={() => setConfirming(null)}
              testId="anime-remove-confirm"
            />
          ) : (
            <button type="button" onClick={() => { clearError(); setConfirming('remove'); }} disabled={isBusy} className={secondaryButton}>
              {t('animeCharacters.files.remove')}
            </button>
          )}
          <p className={subtleClass}>
            {sizeBytes > 0 ? t('animeCharacters.files.hint', { size: formatBytes(sizeBytes) }) : t('animeCharacters.files.hintNoSize')}
          </p>
        </div>
      )}
    </div>
  );
}
