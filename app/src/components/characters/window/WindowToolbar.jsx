import { LayoutGrid, List, Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SelectMenu } from '../../common/SelectMenu';
import { SORTS } from '../../../utils/characterList';
import { cn } from '../../../utils/cn';
import { inputClass, mutedText } from './windowStyles';

const VIEW_ICONS = { grid: LayoutGrid, list: List };

// The top of the right part: the narrow window's menu (`menu`), the search field and, while characters are listed,
// the sort and the grid or list switch.
export function WindowToolbar({ menu, find, onFind, showControls, sort, onSort, view, onView }) {
  const { t } = useTranslation('characters');
  const sortOptions = SORTS.map((id) => ({ value: id, label: t(`sort.${id}`) }));
  return (
    <div className="flex flex-shrink-0 flex-wrap items-center gap-2 border-b border-gray-100 px-3 py-2 pr-14 dark:border-neutral-800 sm:px-4 sm:pr-16">
      {menu}
      <div className="relative min-w-[10rem] flex-1 max-md:w-full max-md:flex-none">
        <Search className={cn('pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2', mutedText)} aria-hidden="true" />
        <input
          type="text"
          value={find}
          onChange={(event) => onFind(event.target.value)}
          placeholder={t('toolbar.search')}
          aria-label={t('toolbar.search')}
          autoComplete="off"
          className={cn(inputClass, 'pl-9 pr-10')}
        />
        {find && (
          <button
            type="button"
            onClick={() => onFind('')}
            aria-label={t('toolbar.clearSearch')}
            title={t('toolbar.clearSearch')}
            className={cn('absolute right-0.5 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center rounded-lg', mutedText)}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>
      {showControls && (
        <>
          <SelectMenu
            className="w-44 max-md:flex-1"
            ariaLabel={t('toolbar.sort')}
            value={sort}
            options={sortOptions}
            onChange={onSort}
            align="right"
          />
          <div className="flex rounded-xl border border-gray-200 p-0.5 dark:border-neutral-700" role="group" aria-label={t('toolbar.view')}>
            {Object.entries(VIEW_ICONS).map(([id, Icon]) => (
              <button
                key={id}
                type="button"
                aria-pressed={view === id}
                title={t(`view.${id}`)}
                aria-label={t(`view.${id}`)}
                onClick={() => onView(id)}
                className={cn(
                  'flex h-10 w-10 items-center justify-center rounded-lg transition-colors sm:h-9 sm:w-9',
                  view === id ? 'bg-indigo-50 text-indigo-700 dark:bg-indigo-500/20 dark:text-indigo-300' : mutedText
                )}
              >
                <Icon className="h-4 w-4" aria-hidden="true" />
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
