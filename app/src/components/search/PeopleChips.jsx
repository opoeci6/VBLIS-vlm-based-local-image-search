import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

// The people of the search, as removable pills under the search box, like the characters'. `people`: [{ id, name }].
export const PeopleChips = ({ people, onRemove, className = '' }) => {
  const { t } = useTranslation('search');
  if (!people || people.length === 0) return null;

  return (
    <div className={`flex flex-wrap items-center gap-2 ${className}`} role="group" aria-label={t('people.chipsLabel')}>
      {people.map((person) => (
        <span
          key={person.id}
          data-testid="person-chip"
          className="inline-flex max-w-full items-center gap-1.5 pl-3 pr-1.5 py-1 bg-indigo-50 dark:bg-indigo-500/10 border border-indigo-200 dark:border-indigo-500/30 rounded-2xl text-xs font-semibold text-indigo-700 dark:text-indigo-300"
        >
          <span className="min-w-0 break-words">{person.name}</span>
          <button
            type="button"
            onClick={() => onRemove(person.id)}
            aria-label={t('people.remove', { name: person.name })}
            title={t('people.remove', { name: person.name })}
            className="-my-3 -mr-2 flex h-10 w-10 flex-shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors hover:bg-indigo-100 dark:hover:bg-indigo-500/20 sm:-my-2 sm:-mr-1.5 sm:h-8 sm:w-8"
          >
            <X className="w-3 h-3" />
          </button>
        </span>
      ))}
    </div>
  );
};
