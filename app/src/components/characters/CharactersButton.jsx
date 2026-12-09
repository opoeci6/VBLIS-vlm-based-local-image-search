import { ChevronRight, UsersRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { characterName } from '../../utils/characterNames';
import { formatNumber } from '../../utils/formatters';

/**
 * The long button that opens the Characters window: the names of the chosen characters (`selected`, entries of the
 * search filters) with "Change", or "Choose characters" with how many there are in the pictures (`count`, left out
 * while it is not known).
 */
export function CharactersButton({ selected, count, onClick }) {
  const { t, i18n } = useTranslation('characters');
  const names = selected.map((entry) => characterName(entry, i18n.language) || entry.id);
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex min-h-[52px] w-full cursor-pointer items-center gap-3 rounded-xl border border-gray-200 bg-white px-3 py-2 text-left transition-colors hover:bg-gray-50 dark:border-neutral-700 dark:bg-neutral-800/60 dark:hover:bg-neutral-700"
    >
      <UsersRound className="h-5 w-5 flex-shrink-0 text-indigo-500 dark:text-indigo-400" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold text-neutral-900 dark:text-neutral-100">
          {names.length > 0 ? names.join(', ') : t('button.choose')}
        </span>
        {(names.length > 0 || typeof count === 'number') && (
          <span className="block text-xs text-neutral-500 dark:text-neutral-400">
            {names.length > 0 ? t('button.change') : t('button.count', { count, formatted: formatNumber(count) })}
          </span>
        )}
      </span>
      <ChevronRight className="h-4 w-4 flex-shrink-0 text-neutral-500 dark:text-neutral-400" aria-hidden="true" />
    </button>
  );
}
