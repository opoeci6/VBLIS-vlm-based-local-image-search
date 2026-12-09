import { useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { CharacterPicker } from '../CharacterPicker';
import { SuggestInput } from '../../common/SuggestInput';
import { MAX_NAME_LENGTH, NEEDED_PICTURES } from '../../../utils/characterList';
import { characterName } from '../../../utils/characterNames';
import { formatNumber } from '../../../utils/formatters';
import { errorText, mutedText, primaryButton } from './windowStyles';

/**
 * "Who is this?" at the bottom of a group: pick a character or create one, then name the ticked pictures. A new
 * character also gets a Series field. `onName({ character_id } | { name, series }, label)` makes the request.
 */
export function WhoIsThis({ ticked, busy, error, seriesSuggestions, onName }) {
  const { t, i18n } = useTranslation('characters');
  // null, { character } for one that exists, or { name } for a new one
  const [target, setTarget] = useState(null);
  const [series, setSeries] = useState('');

  const isNew = Boolean(target && !target.character);
  const label = target?.character ? characterName(target.character, i18n.language) : target?.name ?? '';

  const submit = () => {
    if (!target || ticked === 0 || busy) return;
    onName(target.character ? { character_id: target.character.id } : { name: target.name, series: series.trim() }, label);
  };

  return (
    <div className="relative flex-shrink-0 border-t border-gray-200 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-900 sm:px-4">
      {target ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex min-h-10 min-w-0 items-center gap-1 rounded-xl border border-indigo-200 bg-indigo-50 py-1 pl-3 pr-1 text-sm font-semibold text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-200">
            <span className="min-w-0 truncate">{label}</span>
            <button
              type="button"
              onClick={() => setTarget(null)}
              disabled={busy}
              aria-label={t('unknown.takeBack', { name: label })}
              title={t('unknown.takeBack', { name: label })}
              className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg hover:bg-indigo-100 dark:hover:bg-indigo-500/30"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </span>
          {isNew && (
            <SuggestInput
              className="w-56 max-sm:flex-1"
              value={series}
              onChange={setSeries}
              suggestions={seriesSuggestions}
              newLabel={(text) => t('details.newSeries', { name: text })}
              placeholder={t('unknown.seriesPlaceholder')}
              ariaLabel={t('unknown.seriesPlaceholder')}
              maxLength={MAX_NAME_LENGTH}
              disabled={busy}
            />
          )}
          <button type="button" onClick={submit} disabled={ticked === 0 || busy} className={primaryButton}>
            {ticked === 0 ? t('unknown.nothingTicked') : t('unknown.nameButton', { count: ticked, formatted: formatNumber(ticked) })}
          </button>
        </div>
      ) : (
        <div className="sm:max-w-md">
          <CharacterPicker
            listAbove
            placeholder={t('unknown.whoPlaceholder')}
            onPick={(character) => setTarget({ character })}
            onCreate={(name) => setTarget({ name })}
          />
        </div>
      )}
      {isNew && ticked < NEEDED_PICTURES && (
        <p className={`mt-2 text-xs ${mutedText}`}>{t('unknown.needFive', { needed: NEEDED_PICTURES })}</p>
      )}
      {error && <p role="alert" className={`${errorText} mt-2`}>{error}</p>}
    </div>
  );
}
