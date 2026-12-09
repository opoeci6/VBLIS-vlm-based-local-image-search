import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { MAX_NAMES, MAX_NAME_LENGTH, addName } from '../../../utils/characterList';
import { inputClass, mutedText, plainButton } from './windowStyles';

// Enter belongs to the input method while it composes (Chinese, Japanese): not a name yet.
const isComposing = (event) => event.nativeEvent?.isComposing === true || event.keyCode === 229;

/**
 * The user's own names for a character: chips with an x, and a field. Enter (or Add) puts the typed text in the
 * list. `typed` is the text in the field, kept by the parent, because a name still typed when Save is pressed counts.
 */
export function NamesField({ id, names, onNames, typed, onTyped, disabled, autoFocus = false }) {
  const { t } = useTranslation('characters');
  const full = names.length >= MAX_NAMES;
  const commit = () => {
    onNames(addName(names, typed));
    onTyped('');
  };
  return (
    <div className="space-y-2">
      {names.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {names.map((name) => (
            <li
              key={name}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-100 bg-indigo-50 pl-2.5 pr-0.5 text-xs font-semibold text-indigo-700 dark:border-indigo-500/20 dark:bg-indigo-500/10 dark:text-indigo-300"
            >
              <span className="break-all">{name}</span>
              <button
                type="button"
                disabled={disabled}
                onClick={() => onNames(names.filter((other) => other !== name))}
                aria-label={t('names.remove', { name })}
                title={t('names.remove', { name })}
                className="flex h-10 w-10 items-center justify-center rounded-md hover:bg-indigo-100 disabled:opacity-40 dark:hover:bg-indigo-500/20 sm:h-8 sm:w-8"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <input
          id={id}
          type="text"
          value={typed}
          maxLength={MAX_NAME_LENGTH}
          disabled={disabled || full}
          autoComplete="off"
          autoFocus={autoFocus}
          onChange={(event) => onTyped(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || isComposing(event)) return;
            event.preventDefault();
            commit();
          }}
          className={inputClass}
        />
        <button type="button" onClick={commit} disabled={disabled || full || !typed.trim()} className={plainButton}>{t('names.add')}</button>
      </div>
      {full && <p className={`text-xs ${mutedText}`}>{t('names.limit', { max: MAX_NAMES })}</p>}
    </div>
  );
}
