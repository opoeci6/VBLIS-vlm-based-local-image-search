import { useId, useState } from 'react';
import { AlertTriangle, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { DownloadSourceControl } from '../../runtime/DownloadSourceControl';
import { RuntimeProgress } from '../../runtime/RuntimeProgress';
import { VARIANTS, errorText, variantName } from '../../runtime/runtimeText';
import { useRuntimeState } from '../../runtime/useRuntimeState';
import { Fact, cardClass, errorClass, primaryButton, secondaryButton } from './serverUi';
import { cn } from '../../utils/cn';
import { formatBytes } from '../../utils/formatters';
import { SectionTitle } from './SectionTitle';

const subtleClass = 'text-[11px] text-neutral-500 dark:text-neutral-400';

// One action of the clean-up card: what it does on the left, its button on the right (below the text on a narrow
// screen). The button names the text as its description through `hintId`.
function ActionRow({ hint, hintId, children }) {
  return (
    <div className="flex flex-col gap-2 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <p id={hintId} className={cn(subtleClass, 'min-w-0')}>{hint}</p>
      <div className="flex flex-col sm:flex-shrink-0">{children}</div>
    </div>
  );
}

function RuntimeSectionBody({ api }) {
  const { t } = useTranslation('runtime');
  const state = useRuntimeState(api);
  // The variant waiting for the user's confirmation, or null.
  const [pending, setPending] = useState(null);
  const [isBusy, setIsBusy] = useState(false);
  // 'done' | 'failed' | null
  const [outcome, setOutcome] = useState(null);
  const removeHintId = useId();
  const repairHintId = useId();

  // The commands answer at once and work in the background: progress, failures and the end arrive as states.
  // Only the clean-up finishes within its call, so only it says Done.
  const run = async (action, announceDone = false) => {
    setIsBusy(true);
    setOutcome(null);
    try {
      await action();
      if (announceDone) setOutcome('done');
    } catch {
      setOutcome('failed');
    } finally {
      setIsBusy(false);
    }
  };

  const confirmSwitch = async () => {
    const variant = pending;
    setPending(null);
    await run(() => api.switchVariant(variant));
  };

  if (!state) {
    return (
      <div className="space-y-4">
        <SectionTitle>{t('section.title')}</SectionTitle>
        <p className="flex items-center gap-2 text-xs text-neutral-500" role="status">
          <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          {t('section.loading')}
        </p>
      </div>
    );
  }

  const installed = state.variant;
  // A switch downloads while the old engine keeps running: the progress shows here, in the app.
  const switching = state.backendRunning === true && (state.phase === 'downloading' || state.phase === 'extracting');
  const showError = state.phase === 'running' && Boolean(state.error);
  const errorDetail = typeof state.error?.detail === 'string' ? state.error.detail : '';
  // The size of a download that is still to do; nothing when the files are on disk already.
  const downloadSize = (variant) => state.variants?.[variant]?.downloadBytes ?? 0;
  const switchLabel = (variant) => (downloadSize(variant) > 0
    ? t('section.switchTo', { name: variantName(t, variant), size: formatBytes(downloadSize(variant)) })
    : t('section.switchToNoDownload', { name: variantName(t, variant) }));
  const recommended = state.recommended?.variant;
  const others = VARIANTS.filter((variant) => variant !== installed && state.variants?.[variant]);
  const touchesDml = (variant) => variant === 'dml' || installed === 'dml';

  return (
    <div className="space-y-4">
      <SectionTitle>{t('section.title')}</SectionTitle>

      <div className={cardClass}>
        <Fact label={t('section.installed')}>{installed ? variantName(t, installed) : t('section.none')}</Fact>
        <Fact label={t('section.diskUsed')}>{formatBytes(state.installedPacksBytes)}</Fact>
        {installed && recommended && recommended !== installed && (
          <p className={subtleClass} data-testid="runtime-recommended-hint">
            {t('section.recommendedHint', { name: variantName(t, recommended) })}
          </p>
        )}
      </div>

      {showError && (
        <div className="flex items-start gap-2.5 border border-rose-300 dark:border-rose-500/30 bg-rose-50/80 dark:bg-rose-950/30 rounded-xl p-3" role="alert" data-testid="runtime-error">
          <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
          <div className="min-w-0 space-y-1">
            <p className="text-xs font-semibold text-rose-700 dark:text-rose-300">{errorText(t, state.error, state)}</p>
            {errorDetail && <p className="font-mono text-[11px] text-neutral-500 dark:text-neutral-400 break-all">{errorDetail}</p>}
          </div>
        </div>
      )}

      {switching ? (
        <RuntimeProgress state={state} api={api} />
      ) : pending ? (
        <div className="p-4 bg-gray-50 dark:bg-neutral-950/50 border border-amber-300 dark:border-amber-500/30 rounded-xl space-y-3" data-testid="runtime-switch-confirm">
          <p className="text-sm font-semibold text-neutral-800 dark:text-neutral-200">
            {downloadSize(pending) > 0
              ? t('section.switchConfirm', { name: variantName(t, pending), size: formatBytes(downloadSize(pending)) })
              : t('section.switchConfirmNoDownload', { name: variantName(t, pending) })}
          </p>
          {touchesDml(pending) && <p className={subtleClass}>{t('section.switchDmlNote')}</p>}
          <div className="flex gap-2">
            <button type="button" onClick={confirmSwitch} className={primaryButton}>{t('section.switchConfirmButton')}</button>
            <button type="button" onClick={() => setPending(null)} className={secondaryButton}>{t('common:cancel')}</button>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            {others.map((variant) => (
              <button key={variant} type="button" onClick={() => { setOutcome(null); setPending(variant); }} disabled={isBusy} className={secondaryButton}>
                {switchLabel(variant)}
              </button>
            ))}
          </div>
          {others.some(touchesDml) && <p className={subtleClass}>{t('section.switchDmlNote')}</p>}
        </div>
      )}

      <div className="space-y-2">
        <div className={cn(cardClass, 'space-y-0 divide-y divide-gray-200/80 dark:divide-neutral-800')}>
          <ActionRow hint={t('section.removeUnusedHint')} hintId={removeHintId}>
            <button type="button" onClick={() => run(() => api.removeUnused(), true)} disabled={isBusy || switching} aria-describedby={removeHintId} className={secondaryButton}>{t('section.removeUnused')}</button>
          </ActionRow>
          <ActionRow hint={t('section.repairHint')} hintId={repairHintId}>
            <button type="button" onClick={() => run(() => api.repair())} disabled={isBusy || switching} aria-describedby={repairHintId} className={secondaryButton}>{t('section.repair')}</button>
          </ActionRow>
        </div>
        {isBusy && <Loader2 className="w-3.5 h-3.5 animate-spin text-neutral-500" aria-hidden="true" />}
        {outcome === 'done' && !showError && <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400" role="status">{t('section.done')}</p>}
        {outcome === 'failed' && <p className={errorClass} role="alert">{t('section.failed')}</p>}
      </div>
    </div>
  );
}

// "AI engine" in Settings, Models and GPU (the Windows app, owner): the installed runtime pack variant and what
// it takes on disk, a switch to another variant, clean-up and repair. Nothing in a browser, in dev or in tests: there
// the page has no `electronAPI.runtime`, and the section renders nothing.
export function RuntimeSection() {
  const api = window.electronAPI?.runtime;
  return api ? <RuntimeSectionBody api={api} /> : null;
}

function RuntimeSourceBody({ api }) {
  const state = useRuntimeState(api);
  return state ? <DownloadSourceControl api={api} source={state.downloadSource} section /> : null;
}

// Settings, Downloads: where the AI engine is downloaded from. Nothing where RuntimeSection is nothing.
export function RuntimeSourceSection() {
  const api = window.electronAPI?.runtime;
  return api ? <RuntimeSourceBody api={api} /> : null;
}
