import { useState } from 'react';
import { AlertTriangle, Circle, CircleDot, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { DownloadSourceControl } from './DownloadSourceControl';
import { RuntimeProgress } from './RuntimeProgress';
import { RuntimeShell } from './RuntimeShell';
import { VARIANTS, errorText, reasonText, uniqueGpuNames, variantDescription, variantName } from './runtimeText';
import { ProxyControl } from '../components/settings/ProxyControl';
import { cardClass, errorClass, primaryButton, secondaryButton } from '../components/settings/serverUi';
import { cn } from '../utils/cn';
import { getProxyApi } from '../utils/electron';
import { formatBytes } from '../utils/formatters';

// The neutral view of the first moment, while the main process still looks at the machine and the packs.
export function RuntimeLoadingScreen() {
  const { t } = useTranslation('runtime');
  return (
    <RuntimeShell>
      <div className="flex items-center justify-center gap-3 py-16 text-neutral-500 dark:text-neutral-400" role="status">
        <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
        <span className="text-sm font-medium">{t('loading')}</span>
      </div>
    </RuntimeShell>
  );
}

function VariantCard({ variant, info, selected, recommended, onSelect, disabled }) {
  const { t } = useTranslation('runtime');
  const Indicator = selected ? CircleDot : Circle;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      onClick={() => onSelect(variant)}
      data-variant={variant}
      className={cn(
        'w-full text-left rounded-2xl border p-4 transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed',
        selected
          ? 'border-2 border-indigo-500 bg-indigo-50/60 dark:bg-indigo-500/10'
          : 'border-gray-200 dark:border-neutral-800 bg-white dark:bg-neutral-900/50 hover:border-indigo-300 dark:hover:border-indigo-500/40'
      )}
    >
      <div className="flex items-start gap-3">
        <Indicator className="w-5 h-5 mt-0.5 flex-shrink-0 text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-bold text-neutral-900 dark:text-white">{variantName(t, variant)}</span>
            {recommended && (
              <span className="px-2 py-0.5 rounded-full border border-emerald-300 dark:border-emerald-500/40 bg-emerald-50 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[11px] font-bold">
                {t('card.recommended')}
              </span>
            )}
            {info?.installed && (
              <span className="px-2 py-0.5 rounded-full border border-gray-300 dark:border-neutral-700 text-neutral-600 dark:text-neutral-300 text-[11px] font-bold">
                {t('card.installed')}
              </span>
            )}
          </div>
          <p className="text-xs text-neutral-500 dark:text-neutral-400">{variantDescription(t, variant)}</p>
          <p className="flex flex-wrap gap-x-4 text-xs font-semibold text-neutral-700 dark:text-neutral-300">
            {info?.downloadBytes > 0 && <span>{t('card.download', { size: formatBytes(info.downloadBytes) })}</span>}
            {info?.unpackedBytes > 0 && <span>{t('card.disk', { size: formatBytes(info.unpackedBytes) })}</span>}
          </p>
        </div>
      </div>
    </button>
  );
}

function ErrorBox({ state, api }) {
  const { t } = useTranslation('runtime');
  const { error } = state;
  const detail = typeof error?.detail === 'string' ? error.detail : '';
  return (
    <div
      className="flex items-start gap-3 border border-rose-300 dark:border-rose-500/30 bg-rose-50/80 dark:bg-rose-950/30 rounded-2xl p-4"
      role="alert"
      data-testid="runtime-error"
    >
      <AlertTriangle className="w-5 h-5 mt-0.5 flex-shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-2">
        <p className="text-sm font-semibold text-rose-700 dark:text-rose-300">{errorText(t, error, state)}</p>
        {detail && <p className="font-mono text-[11px] text-neutral-500 dark:text-neutral-400 break-all">{detail}</p>}
        <button type="button" onClick={() => api.retry()} className={primaryButton}>{t('errors.retry')}</button>
      </div>
    </div>
  );
}

// The "Offline or slow connection?" part: pick files fetched elsewhere, copy the links, open the release page,
// choose where to download from. `variant` is the card the user has selected: the files and links are those of it.
function OfflineSection({ state, api, variant }) {
  const { t } = useTranslation('runtime');
  // 'linksCopied' | 'actionFailed' | null
  const [notice, setNotice] = useState(null);
  const missing = Array.isArray(state.missingParts) ? state.missingParts : [];

  const run = async (action, success = null) => {
    setNotice(null);
    try {
      const result = await action();
      if (result && result.success === false) throw new Error('failed');
      setNotice(success);
    } catch {
      setNotice('actionFailed');
    }
  };

  return (
    <section className={cn(cardClass, 'space-y-3')} aria-labelledby="runtime-offline-title" data-testid="runtime-offline">
      <h3 id="runtime-offline-title" className="text-sm font-bold text-neutral-900 dark:text-white">{t('offline.title')}</h3>
      <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('offline.intro')}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => run(() => api.useLocalFiles(variant))} className={secondaryButton}>{t('offline.useFiles')}</button>
        <button type="button" onClick={() => run(() => api.copyLinks(variant), 'linksCopied')} className={secondaryButton}>{t('offline.copyLinks')}</button>
        <button type="button" onClick={() => run(() => api.openDownloadPage())} className={secondaryButton}>{t('offline.openPage')}</button>
      </div>
      {notice === 'linksCopied' && <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400" role="status">{t('offline.linksCopied')}</p>}
      {notice === 'actionFailed' && <p className={errorClass} role="alert">{t('offline.actionFailed')}</p>}
      {missing.length > 0 && (
        <div className="space-y-1" data-testid="runtime-missing">
          <p className="text-xs font-semibold text-amber-700 dark:text-amber-300">{t('offline.missing')}</p>
          <ul className="space-y-0.5">
            {missing.map((part) => (
              <li key={part.name} className="flex justify-between gap-3 font-mono text-[11px] text-neutral-700 dark:text-neutral-300">
                <span className="min-w-0 break-all">{part.name}</span>
                <span className="flex-shrink-0">{formatBytes(part.size)}</span>
              </li>
            ))}
          </ul>
          <p className="text-[11px] text-neutral-500 dark:text-neutral-400">{t('offline.missingHint')}</p>
        </div>
      )}
      <div className="border-t border-gray-200 dark:border-neutral-800 pt-3">
        <DownloadSourceControl api={api} source={state.downloadSource} />
      </div>
      {/* Someone who needs a proxy needs it before the first download, so it is here too (the divider only with the bridge) */}
      {getProxyApi() && (
        <div className="border-t border-gray-200 dark:border-neutral-800 pt-3">
          <ProxyControl compact />
        </div>
      )}
    </section>
  );
}

// Shown for the phases needs-setup, downloading, extracting and error: choose a variant and install it, watch
// the progress, read what went wrong. `state` is the runtime state; `api` is window.electronAPI.runtime.
export function RuntimeSetupScreen({ state, api }) {
  const { t } = useTranslation('runtime');
  const [picked, setPicked] = useState(null);
  const [isStarting, setIsStarting] = useState(false);
  const [startFailed, setStartFailed] = useState(false);

  const inProgress = state.phase === 'downloading' || state.phase === 'extracting';
  const hasError = state.phase === 'error' && Boolean(state.error);
  // Without a manifest there is nothing to choose or download: the build is incomplete.
  const noManifest = hasError && state.error.code === 'no_manifest';
  // Only the variants this build's manifest offers (a build without the DirectML pack has no dml card)
  const shown = VARIANTS.filter((variant) => state.variants?.[variant]);
  const offered = (variant) => (shown.includes(variant) ? variant : null);
  const selected = offered(picked) ?? offered(state.target) ?? offered(state.recommended?.variant)
    ?? (shown.includes('cpu') ? 'cpu' : shown[0]);
  const gpuNames = uniqueGpuNames(state.recommended?.gpus);
  const reason = reasonText(t, state.recommended);

  const install = async () => {
    setIsStarting(true);
    setStartFailed(false);
    try {
      await api.install(selected);
    } catch {
      setStartFailed(true);
    } finally {
      setIsStarting(false);
    }
  };

  return (
    <RuntimeShell>
      <div className="space-y-5" data-testid="runtime-setup">
        <div className="space-y-1.5">
          <h1 className="text-xl font-bold text-neutral-900 dark:text-white">{t('setup.title')}</h1>
          <p className="text-sm text-neutral-600 dark:text-neutral-300">{t('setup.intro')}</p>
        </div>

        {inProgress ? (
          <RuntimeProgress state={state} api={api} />
        ) : (
          <>
            {hasError && <ErrorBox state={state} api={api} />}
            {!noManifest && (
              <>
                <div className="space-y-2">
                  <h2 className="text-xs font-bold uppercase tracking-wider text-neutral-500 dark:text-neutral-400">{t('setup.choose')}</h2>
                  <div role="radiogroup" aria-label={t('setup.choose')} className="space-y-2.5">
                    {shown.map((variant) => (
                      <VariantCard
                        key={variant}
                        variant={variant}
                        info={state.variants?.[variant]}
                        selected={selected === variant}
                        recommended={state.recommended?.variant === variant}
                        onSelect={setPicked}
                        disabled={isStarting}
                      />
                    ))}
                  </div>
                  {reason && <p className="text-xs font-medium text-neutral-700 dark:text-neutral-300" data-testid="runtime-reason">{reason}</p>}
                  {gpuNames.length > 0 && (
                    <p className="text-[11px] text-neutral-500 dark:text-neutral-400">{t('setup.detected', { gpus: gpuNames.join(', ') })}</p>
                  )}
                </div>
                {startFailed && <p className={errorClass} role="alert">{t('offline.actionFailed')}</p>}
                <button type="button" onClick={install} disabled={isStarting || !selected} className={cn(primaryButton, 'w-full sm:w-auto')}>
                  {isStarting && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
                  {isStarting ? t('setup.installing') : t('setup.install')}
                </button>
                <OfflineSection state={state} api={api} variant={selected} />
              </>
            )}
          </>
        )}
      </div>
    </RuntimeShell>
  );
}
