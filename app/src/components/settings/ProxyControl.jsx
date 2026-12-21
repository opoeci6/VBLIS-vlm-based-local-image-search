import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getProxyApi } from '../../utils/electron';
import { SectionTitle } from './SectionTitle';
import { Field, errorClass, primaryButton } from './serverUi';

const MODES = ['system', 'none', 'custom'];

const radioClass = 'flex items-center gap-2 text-xs font-semibold text-neutral-700 dark:text-neutral-300 cursor-pointer max-sm:min-h-10';
const noteClass = 'text-[11px] text-neutral-500 dark:text-neutral-400 break-all';

// What the main process answers, made safe to read: an unknown mode counts as the Windows settings.
const readProxy = (value) => ({
  mode: MODES.includes(value?.mode) ? value.mode : 'system',
  address: typeof value?.address === 'string' ? value.address : null,
  effective: typeof value?.effective === 'string' ? value.effective : null,
});

// Used before the first answer when the bridge cannot be read at all, so that the user can still choose.
const FALLBACK = { mode: 'system', address: null, effective: null };

// "Proxy": how the Windows app reaches the internet for updates, the AI engine and the models. Renders nothing
// without the bridge (window.electronAPI.proxy: a browser, a server). `compact` is the small heading of the
// setup screen; Settings shows the section title.
//
// Two things are kept apart: `saved` is what the main process has (and what it uses right now), `edited` is
// what the user changed and has not saved yet (null: nothing). When the window gets the focus back, `saved`
// is read again, because the user may have switched a proxy app on or off meanwhile; `edited` is never
// touched by that read.
export function ProxyControl({ compact = false }) {
  const { t } = useTranslation('runtime');
  const api = getProxyApi();
  const baseId = useId();
  const [saved, setSaved] = useState(null);
  // { mode, address } | null
  const [edited, setEdited] = useState(null);
  // 'saved' | 'invalid' | 'failed' | null
  const [outcome, setOutcome] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const mountedRef = useRef(true);
  // Counts the writes to `saved`: an answer that was asked for before a later one (or before a save) is dropped.
  const stampRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!api) return;
    const stamp = ++stampRef.current;
    try {
      const answer = await api.get();
      if (mountedRef.current && stamp === stampRef.current) setSaved(readProxy(answer));
    } catch {
      // Keep what is shown; only the very first read has to give something, or Save would never be usable.
      if (mountedRef.current && stamp === stampRef.current) setSaved((current) => current ?? FALLBACK);
    }
  }, [api]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (!api) return undefined;
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [api, refresh]);

  if (!api) return null;

  const mode = edited?.mode ?? saved?.mode ?? 'system';
  const address = edited?.address ?? saved?.address ?? '';
  const trimmed = address.trim();

  const edit = (next) => {
    setEdited({ mode, address, ...next });
    setOutcome(null);
  };

  const save = async () => {
    setIsSaving(true);
    setOutcome(null);
    try {
      const result = await api.set(mode === 'custom' ? { mode, address: trimmed } : { mode });
      if (!mountedRef.current) return;
      if (result && result.success === false) {
        setOutcome(result.error === 'invalid_address' ? 'invalid' : 'failed');
      } else {
        // The answer holds the address as the main process normalised it: it replaces what was typed.
        stampRef.current += 1;
        setSaved(result?.proxy ? readProxy(result.proxy) : { mode, address: mode === 'custom' ? trimmed : null, effective: null });
        setEdited(null);
        setOutcome('saved');
      }
    } catch (error) {
      // Electron wraps a rejection ("Error invoking remote method ...: Error: invalid_address").
      if (mountedRef.current) setOutcome(String(error?.message ?? error).includes('invalid_address') ? 'invalid' : 'failed');
    } finally {
      if (mountedRef.current) setIsSaving(false);
    }
  };

  // What is used right now matters only while the Windows settings are the saved choice: the other two say it
  // themselves.
  const effective = saved?.mode === 'system' ? saved.effective : null;
  const isSocks = effective !== null && /^socks/i.test(effective);
  const noteId = `${baseId}-current`;
  const title = t('proxy.title');
  const choiceLabel = { system: t('proxy.system'), none: t('proxy.none'), custom: t('proxy.custom') };

  return (
    <div className={compact ? 'space-y-2.5' : 'space-y-4'} data-testid="proxy-control">
      {compact
        ? <h4 className="text-xs font-bold text-neutral-700 dark:text-neutral-300">{title}</h4>
        : <SectionTitle>{title}</SectionTitle>}
      <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('proxy.description')}</p>
      <div role="radiogroup" aria-label={title} className="space-y-1.5">
        {MODES.map((value) => (
          <div key={value}>
            <label className={radioClass}>
              <input
                type="radio"
                name={`${baseId}-mode`}
                checked={mode === value}
                onChange={() => edit({ mode: value })}
                aria-describedby={value === 'system' && effective !== null ? noteId : undefined}
                className="h-4 w-4 accent-indigo-600"
              />
              {choiceLabel[value]}
            </label>
            {value === 'system' && effective !== null && (
              <div id={noteId} className="mt-0.5 ml-6 space-y-0.5">
                <p className={noteClass}>{effective === 'direct' ? t('proxy.currentDirect') : t('proxy.currentProxy', { address: effective })}</p>
                {isSocks && <p className={noteClass}>{t('proxy.socksNote')}</p>}
              </div>
            )}
          </div>
        ))}
      </div>
      {mode === 'custom' && (
        <Field
          id={`${baseId}-address`}
          label={t('proxy.address')}
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="127.0.0.1:7890"
          value={address}
          onChange={(value) => edit({ address: value })}
          hint={t('proxy.addressHint')}
        />
      )}
      {outcome === 'invalid' && <p className={errorClass} role="alert">{t('proxy.invalidAddress')}</p>}
      {outcome === 'failed' && <p className={errorClass} role="alert">{t('proxy.failed')}</p>}
      {outcome === 'saved' && <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400" role="status">{t('proxy.saved')}</p>}
      <button
        type="button"
        onClick={save}
        disabled={isSaving || saved === null || (mode === 'custom' && !trimmed)}
        className={primaryButton}
      >
        {t('proxy.save')}
      </button>
    </div>
  );
}
