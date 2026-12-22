import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { SectionTitle } from '../components/settings/SectionTitle';
import { Field, errorClass, primaryButton } from '../components/settings/serverUi';

// "Download source": where the runtime pack comes from, GitHub (the default) or a mirror. Used by the setup
// screen and by Settings. `source` is the state's downloadSource ({ kind, url, baseUrl }); `api` is
// window.electronAPI.runtime. The main process checks the address: an invalid one is answered with
// { success: false, error: 'invalid_url' } (a rejection with that message is handled too). `section`: a section of
// Settings with its title, which says what it is the source of; the setup screen is about the AI engine anyway.
export function DownloadSourceControl({ api, source, section = false }) {
  const { t } = useTranslation('runtime');
  const [kind, setKind] = useState(source?.kind === 'custom' ? 'custom' : 'github');
  const [url, setUrl] = useState(source?.url ?? '');
  // 'invalid' | 'failed' | 'saved' | null
  const [outcome, setOutcome] = useState(null);
  const [isSaving, setIsSaving] = useState(false);

  // A source changed elsewhere (another save, a state pushed by the main process) replaces what was typed.
  const sourceKey = `${source?.kind}|${source?.url}`;
  const [seenKey, setSeenKey] = useState(sourceKey);
  if (seenKey !== sourceKey) {
    setSeenKey(sourceKey);
    setKind(source?.kind === 'custom' ? 'custom' : 'github');
    setUrl(source?.url ?? '');
  }

  const save = async () => {
    setIsSaving(true);
    setOutcome(null);
    try {
      const result = await api.setDownloadSource(kind === 'custom' ? { kind: 'custom', url: url.trim() } : { kind: 'github' });
      // The main process answers { success: false, error: 'invalid_url' } for a bad address; a rejection is another failure.
      if (result && result.success === false) setOutcome(result.error === 'invalid_url' ? 'invalid' : 'failed');
      else setOutcome('saved');
    } catch (error) {
      // Electron wraps a rejection ("Error invoking remote method ...: Error: invalid_url").
      setOutcome(String(error?.message ?? error).includes('invalid_url') ? 'invalid' : 'failed');
    } finally {
      setIsSaving(false);
    }
  };

  const title = section ? t('source.sectionTitle') : t('source.title');
  const radioClass = 'flex items-center gap-2 text-xs font-semibold text-neutral-700 dark:text-neutral-300 cursor-pointer max-sm:min-h-10';

  return (
    <div className={section ? 'space-y-4' : 'space-y-2.5'} data-testid="download-source">
      {section
        ? <SectionTitle>{title}</SectionTitle>
        : <h4 className="text-xs font-bold text-neutral-700 dark:text-neutral-300">{title}</h4>}
      <div role="radiogroup" aria-label={title} className="space-y-1.5">
        <label className={radioClass}>
          <input
            type="radio"
            name="runtime-download-source"
            checked={kind === 'github'}
            onChange={() => { setKind('github'); setOutcome(null); }}
            className="h-4 w-4 accent-indigo-600"
          />
          {t('source.github')}
        </label>
        <label className={radioClass}>
          <input
            type="radio"
            name="runtime-download-source"
            checked={kind === 'custom'}
            onChange={() => { setKind('custom'); setOutcome(null); }}
            className="h-4 w-4 accent-indigo-600"
          />
          {t('source.custom')}
        </label>
      </div>
      {kind === 'custom' && (
        <Field
          id="runtime-source-url"
          label={t('source.url')}
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={url}
          onChange={(value) => { setUrl(value); setOutcome(null); }}
          hint={t('source.urlHint')}
        />
      )}
      {source?.baseUrl && (
        <p className="text-[11px] text-neutral-500 dark:text-neutral-400 break-all">{t('source.current', { url: source.baseUrl })}</p>
      )}
      {outcome === 'invalid' && <p className={errorClass} role="alert">{t('source.invalidUrl')}</p>}
      {outcome === 'failed' && <p className={errorClass} role="alert">{t('source.failed')}</p>}
      {outcome === 'saved' && <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400" role="status">{t('source.saved')}</p>}
      <button
        type="button"
        onClick={save}
        disabled={isSaving || (kind === 'custom' && !url.trim())}
        className={primaryButton}
      >
        {t('source.save')}
      </button>
    </div>
  );
}
