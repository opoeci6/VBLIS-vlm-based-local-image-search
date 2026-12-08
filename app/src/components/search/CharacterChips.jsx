import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { characterName } from '../../utils/characterNames';

// The characters of the search, as removable pills under the search box. `characters` are toCharacterEntry entries.
export const CharacterChips = ({ characters, onRemove, className = '' }) => {
  const { t, i18n } = useTranslation('search');
  if (!characters || characters.length === 0) return null;

  return (
    <div className={`flex flex-wrap items-center gap-2 ${className}`} role="group" aria-label={t('characters.chipsLabel')}>
      {characters.map(entry => {
        const name = characterName(entry, i18n.language) || entry.id;
        return (
          <span
            key={entry.id}
            data-testid="character-chip"
            className="inline-flex max-w-full items-center gap-1.5 pl-3 pr-1.5 py-1 bg-indigo-50 dark:bg-indigo-500/10 border border-indigo-200 dark:border-indigo-500/30 rounded-2xl text-xs font-semibold text-indigo-700 dark:text-indigo-300"
          >
            <span className="min-w-0 break-words">{name}</span>
            <button
              type="button"
              onClick={() => onRemove(entry.id)}
              aria-label={t('characters.remove', { name })}
              title={t('characters.remove', { name })}
              className="-my-3 -mr-2 flex h-10 w-10 flex-shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors hover:bg-indigo-100 dark:hover:bg-indigo-500/20 sm:-my-2 sm:-mr-1.5 sm:h-8 sm:w-8"
            >
              <X className="w-3 h-3" />
            </button>
          </span>
        );
      })}
    </div>
  );
};

// The line under the search box after Enter took an exact name for a character: says what is shown, and offers the
// words search instead. `character` is the entry of the chip, `text` what was typed.
export const CharacterNotice = ({ character, text, onSearchAsWords, className = '' }) => {
  const { t, i18n } = useTranslation('search');
  const name = characterName(character, i18n.language) || character.id;
  return (
    <p role="status" data-testid="character-notice" className={`text-xs text-neutral-500 dark:text-neutral-400 ${className}`}>
      <span>{t('characters.showing', { name })}</span>{' '}
      <button
        type="button"
        onClick={onSearchAsWords}
        className="min-h-10 cursor-pointer text-left font-semibold text-indigo-700 underline dark:text-indigo-300 sm:min-h-0"
      >
        {t('characters.asWords', { text })}
      </button>
    </p>
  );
};
