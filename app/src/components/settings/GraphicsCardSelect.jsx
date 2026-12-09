import { useId, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SettingsSelect } from '../common/SettingsSelect';

// The value of the extra row that stands for a chosen card that is not there now; it is never sent.
const MISSING = '__missing';

// The cards by name; the second card of the same name is "Name (2)", the third "Name (3)", in list order.
const withNames = (adapters) => {
  const seen = {};
  return adapters.map((adapter) => {
    const base = adapter.name || adapter.id;
    seen[base] = (seen[base] || 0) + 1;
    return { id: adapter.id, name: seen[base] > 1 ? `${base} (${seen[base]})` : base };
  });
};

// Which graphics card the DirectML engine uses (an owner's choice, saved on this computer). `onChange(value)` takes
// "auto" or a card id and resolves to { ok: true } or { ok: false, code }; `problemText(code, name)` is the text of a
// DirectML problem (the card could not run the model).
export const GraphicsCardSelect = ({ gpuSettings, uiTheme, disabled, onChange, problemText }) => {
  const { t } = useTranslation('settings');
  const id = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(null);

  const cards = withNames(gpuSettings.adapters || []);
  const nameOf = (cardId) => cards.find((card) => card.id === cardId)?.name;
  const defaultName = nameOf(gpuSettings.adapter_default) || nameOf(gpuSettings.adapter_in_use) || cards[0]?.name || '';
  const missing = Boolean(gpuSettings.adapter_missing);
  const value = missing ? MISSING : (gpuSettings.adapter_choice || 'auto');
  const options = [
    ...(missing ? [{ value: MISSING, label: t('performance.adapter.missingOption') }] : []),
    { value: 'auto', label: t('performance.adapter.auto', { name: defaultName }) },
    ...cards.map((card) => ({ value: card.id, label: card.name })),
  ];

  const change = async (next) => {
    if (next === MISSING || next === value || pending) return;
    setPending(true);
    setError(null);
    const result = await onChange(next);
    setPending(false);
    if (result && !result.ok) {
      setError(result.code === 'directml_failed'
        ? problemText('directml_failed', nameOf(next) || '')
        : t('performance.adapter.failed'));
    }
  };

  const busy = disabled || pending;
  return (
    <div className="mt-2 p-3 border border-gray-100 dark:border-neutral-800 rounded-xl bg-gray-50/50 dark:bg-neutral-800/20" data-testid="graphics-card">
      <label htmlFor={id} className="flex items-center gap-1.5 text-xs font-bold text-neutral-700 dark:text-neutral-300 mb-1.5">
        {t('performance.adapter.title')}
        {pending && <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />}
      </label>
      {uiTheme === 'modern' ? (
        <div id={id}>
          <SettingsSelect value={value} onChange={change} options={options} disabled={busy} />
        </div>
      ) : (
        <select
          id={id}
          value={value}
          onChange={(e) => change(e.target.value)}
          disabled={busy}
          className="w-full text-base sm:text-xs p-2 sm:p-1.5 max-sm:min-h-10 rounded-lg bg-white dark:bg-neutral-900 border border-gray-200 dark:border-neutral-700 text-neutral-800 dark:text-neutral-200 focus:outline-none focus:ring-1 focus:ring-indigo-500"
        >
          {options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.value === MISSING}>{option.label}</option>
          ))}
        </select>
      )}
      <span className="block text-[9px] text-neutral-400 dark:text-neutral-500 mt-1.5">{t('performance.adapter.hint')}</span>
      {missing && (
        <span className="block text-[9px] text-amber-500 font-medium mt-1.5">
          {t('performance.adapter.missingNote', { name: nameOf(gpuSettings.adapter_in_use) || defaultName })}
        </span>
      )}
      {error && <span role="alert" className="block text-[9px] text-amber-500 font-medium mt-1.5">{error}</span>}
    </div>
  );
};
