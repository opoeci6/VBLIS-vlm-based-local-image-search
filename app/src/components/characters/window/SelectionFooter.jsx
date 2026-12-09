import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { MAX_CHARACTERS, characterName } from '../../../utils/characterNames';
import { mutedText, plainButton, primaryButton } from './windowStyles';

// The characters chosen for the search, as chips with an x, and the buttons that go on: Clear, Show pictures.
export function SelectionFooter({ selected, onRemove, onClear, onShow }) {
  const { t, i18n } = useTranslation('characters');
  return (
    <div className="flex flex-shrink-0 flex-wrap items-center gap-2 border-t border-gray-200 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-900 sm:px-4">
      <ul aria-label={t('footer.chosen')} className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {selected.map((entry) => {
          const name = characterName(entry, i18n.language) || entry.id;
          return (
            <li
              key={entry.id}
              className="inline-flex items-center gap-1 rounded-full border border-indigo-200 bg-indigo-50 py-0.5 pl-3 pr-0.5 text-xs font-semibold text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-200"
            >
              {name}
              <button
                type="button"
                aria-label={t('footer.remove', { name })}
                title={t('footer.remove', { name })}
                onClick={() => onRemove(entry)}
                className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-indigo-100 dark:hover:bg-indigo-500/30 sm:h-7 sm:w-7"
              >
                <X className="h-3 w-3" aria-hidden="true" />
              </button>
            </li>
          );
        })}
        {selected.length > 1 && <li className={`text-xs ${mutedText}`}>{t('footer.together')}</li>}
        {selected.length >= MAX_CHARACTERS && <li className={`text-xs ${mutedText}`}>{t('footer.limit', { max: MAX_CHARACTERS })}</li>}
      </ul>
      <button type="button" className={plainButton} onClick={onClear}>{t('footer.clear')}</button>
      <button type="button" className={primaryButton} onClick={onShow}>{t('footer.show')}</button>
    </div>
  );
}
