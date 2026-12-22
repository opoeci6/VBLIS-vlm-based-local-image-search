import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useModelDownloadSource } from '../../hooks/useModelDownloadSource';
import { SectionTitle } from './SectionTitle';
import { Field, errorClass, primaryButton } from './serverUi';

const KINDS = [
  { value: 'huggingface', labelKey: 'modelManagement.source.huggingface' },
  { value: 'hf-mirror', labelKey: 'modelManagement.source.hfMirror' },
  { value: 'custom', labelKey: 'modelManagement.source.custom' },
];

const radioClass = 'flex items-center gap-2 text-xs font-semibold text-neutral-700 dark:text-neutral-300 cursor-pointer max-sm:min-h-10';

// Settings, Downloads, "Download models from": where the AI models and the files of anime characters and people in photos
// come from (Hugging Face, the hf-mirror.com mirror or a custom https address). Not the runtime pack's download source
// (RuntimeSourceSection, Windows app only).
export function ModelDownloadSourceControl() {
  const { t } = useTranslation('settings');
  const { source, isSaving, error, saved, save, resetOutcome } = useModelDownloadSource();
  const [kind, setKind] = useState('huggingface');
  const [url, setUrl] = useState('');

  // What the server answers (the first read, or a save) replaces what is shown.
  const sourceKey = source ? `${source.source}|${source.url}` : '';
  const [seenKey, setSeenKey] = useState(sourceKey);
  if (seenKey !== sourceKey) {
    setSeenKey(sourceKey);
    setKind(KINDS.some((item) => item.value === source.source) ? source.source : 'huggingface');
    setUrl(source.url ?? '');
  }

  const choose = (value) => { setKind(value); resetOutcome(); };

  return (
    <div className="space-y-4" data-testid="model-download-source">
      <SectionTitle>{t('modelManagement.source.title')}</SectionTitle>
      <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('modelManagement.source.description')}</p>
      <div role="radiogroup" aria-label={t('modelManagement.source.title')} className="space-y-1.5">
        {KINDS.map((item) => (
          <label key={item.value} className={radioClass}>
            <input
              type="radio"
              name="model-download-source"
              checked={kind === item.value}
              onChange={() => choose(item.value)}
              className="h-4 w-4 accent-indigo-600"
            />
            {t(item.labelKey)}
          </label>
        ))}
      </div>
      {kind === 'custom' && (
        <Field
          id="model-source-url"
          label={t('modelManagement.source.url')}
          type="text"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={url}
          onChange={(value) => { setUrl(value); resetOutcome(); }}
          hint={t('modelManagement.source.urlHint')}
        />
      )}
      {source?.endpoint && (
        <p className="text-[11px] text-neutral-500 dark:text-neutral-400 break-all">{t('modelManagement.source.current', { url: source.endpoint })}</p>
      )}
      <p className="text-[11px] text-neutral-400 dark:text-neutral-500 leading-relaxed">{t('modelManagement.source.note')}</p>
      {error && <p className={errorClass} role="alert">{error}</p>}
      {saved && <p className="text-xs font-medium text-emerald-600 dark:text-emerald-400" role="status">{t('modelManagement.source.saved')}</p>}
      <button
        type="button"
        onClick={() => save({ source: kind, url: url.trim() })}
        disabled={isSaving || (kind === 'custom' && !url.trim())}
        className={primaryButton}
      >
        {t('modelManagement.source.save')}
      </button>
    </div>
  );
}
