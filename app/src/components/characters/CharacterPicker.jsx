import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Plus, UserRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useCharacterSuggestions } from '../../hooks/useCharacterSuggestions';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { characterName, characterOtherName, seriesLine } from '../../utils/characterNames';
import { cn } from '../../utils/cn';

const NO_IDS = Object.freeze([]);
const CREATE_ROW = 'create';

// `tone` picks the colours: 'dark' for a dark surface (the full-size view), 'auto' follows the page (light or dark).
const TONES = {
  dark: {
    input: 'border-white/25 bg-white/10 text-white placeholder:text-neutral-400 focus:border-white/60',
    list: 'border-white/20 bg-neutral-900/95 text-neutral-100',
    active: 'bg-white/20',
    create: 'border-white/20 bg-neutral-900',
    createActive: 'bg-neutral-700',
    muted: 'text-neutral-400',
  },
  auto: {
    input: 'border-neutral-300 bg-white text-neutral-900 placeholder:text-neutral-400 focus:border-indigo-500 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 dark:focus:border-indigo-400',
    list: 'border-neutral-200 bg-white text-neutral-900 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100',
    active: 'bg-indigo-50 dark:bg-white/10',
    create: 'border-neutral-200 bg-white dark:border-neutral-700 dark:bg-neutral-900',
    createActive: 'bg-indigo-50 dark:bg-neutral-800',
    muted: 'text-neutral-500 dark:text-neutral-400',
  },
};

// Enter and the arrow keys belong to the input method while it composes (Chinese and Japanese users press Enter
// to commit what they typed). Some browsers report that only through keyCode 229.
const isComposing = (event) => Boolean(event.nativeEvent?.isComposing) || event.keyCode === 229;

/**
 * A text field that finds anime characters by name. `onPick(character)` gets the chosen suggestion; with `onCreate`
 * the list also offers Create "name" while the text matches no character exactly. `excludeIds` hides characters
 * that are taken already. Esc calls `onCancel` (through the shared Esc stack, so nothing underneath closes).
 * `listAbove`: the list opens upwards, over what is there (for a field at the bottom of the window).
 */
export const CharacterPicker = ({
  onPick,
  onCreate,
  excludeIds = NO_IDS,
  placeholder,
  autoFocus = false,
  onCancel,
  disabled = false,
  tone = 'auto',
  listAbove = false,
}) => {
  const { t, i18n } = useTranslation('media');
  const language = i18n.language;
  const colors = TONES[tone] ?? TONES.auto;
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const inputRef = useRef(null);
  const activeRowRef = useRef(null);
  const byKeyboardRef = useRef(false);
  const listId = useId();

  useEscapeKey(Boolean(onCancel), () => onCancel?.());
  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);

  const text = query.trim();
  const { suggestions, forQuery, loading } = useCharacterSuggestions(query, { all: true });
  // Suggestions that belong to an older text stay on screen while new ones load, but never count as an answer.
  const current = Boolean(text) && forQuery === text;

  const rows = useMemo(() => {
    if (!text) return [];
    const excluded = new Set(excludeIds);
    const found = suggestions.filter(character => !excluded.has(character.id)).map(character => ({
      kind: 'character',
      key: character.id,
      character,
    }));
    // An exact match that is excluded still stops Create: the name would be a duplicate.
    const hasExact = suggestions.some(character => character.exact);
    if (onCreate && current && !hasExact) found.push({ kind: CREATE_ROW, key: CREATE_ROW, name: text });
    return found;
  }, [text, suggestions, excludeIds, onCreate, current]);

  const active = activeIndex >= 0 && activeIndex < rows.length ? activeIndex : -1;
  const open = rows.length > 0;
  // The arrow keys can leave the part of the list that is on screen (the mouse cannot, and must not scroll it).
  useEffect(() => {
    if (active < 0 || !byKeyboardRef.current) return;
    byKeyboardRef.current = false;
    activeRowRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);
  const showNoMatches = current && !loading && rows.length === 0;
  const optionId = (index) => `${listId}-option-${index}`;

  const choose = (row) => {
    if (disabled || !row) return;
    setQuery('');
    setActiveIndex(-1);
    if (row.kind === CREATE_ROW) onCreate?.(row.name);
    else onPick?.(row.character);
  };

  const onKeyDown = (event) => {
    if (isComposing(event)) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (rows.length === 0) return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      byKeyboardRef.current = true;
      setActiveIndex(active < 0 ? (step === 1 ? 0 : rows.length - 1) : (active + step + rows.length) % rows.length);
    } else if (event.key === 'Enter') {
      // Never submit a surrounding form.
      event.preventDefault();
      if (active >= 0) {
        choose(rows[active]);
        return;
      }
      // Nothing highlighted: Enter takes the one exact match; anything else needs a deliberate choice.
      const exact = rows.filter(row => row.kind === 'character' && row.character.exact);
      if (current && exact.length === 1) choose(exact[0]);
    }
  };

  return (
    <div className="relative w-full">
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={active >= 0 ? optionId(active) : undefined}
        aria-autocomplete="list"
        aria-label={t('characters.pickerLabel')}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        value={query}
        disabled={disabled}
        placeholder={placeholder ?? t('characters.pickerPlaceholder')}
        onChange={(event) => {
          setQuery(event.target.value);
          setActiveIndex(-1);
        }}
        onKeyDown={onKeyDown}
        className={cn(
          'min-h-10 w-full rounded-lg border px-3 py-2 text-base outline-none transition-colors disabled:opacity-60 sm:text-sm',
          colors.input
        )}
      />
      {open && (
        <ul
          id={listId}
          role="listbox"
          aria-label={t('characters.pickerLabel')}
          className={cn(
            // scroll-pb: a row scrolled to never ends up under the Create row, which stays at the bottom
            'custom-scrollbar max-h-56 scroll-pb-12 overflow-y-auto overscroll-contain rounded-lg border text-left',
            listAbove ? 'absolute inset-x-0 bottom-full z-10 mb-1 shadow-2xl' : 'mt-1',
            colors.list
          )}
        >
          {rows.map((row, index) => {
            const selected = index === active;
            const rowClass = cn(
              'char-option flex min-h-10 cursor-pointer items-center gap-2 px-3 py-1.5 text-sm',
              selected && colors.active,
              disabled && 'pointer-events-none opacity-60'
            );
            const shared = {
              id: optionId(index),
              ref: selected ? activeRowRef : undefined,
              role: 'option',
              'aria-selected': selected,
              className: rowClass,
              // The input keeps the focus, so the click is not lost to its blur.
              onMouseDown: (event) => event.preventDefault(),
              onMouseEnter: () => setActiveIndex(index),
              onClick: () => choose(row),
            };
            if (row.kind === CREATE_ROW) {
              return (
                <li
                  key={row.key}
                  {...shared}
                  // Always in sight, however many similar names come first
                  className={cn(rowClass, 'sticky bottom-0', rows.length > 1 && 'border-t', colors.create, selected && colors.createActive)}
                >
                  <Plus className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-words">{t('characters.create', { name: row.name })}</span>
                </li>
              );
            }
            const { character } = row;
            const other = characterOtherName(character, language);
            const series = seriesLine(character.series, language);
            return (
              <li key={row.key} {...shared}>
                <UserRound className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
                <span className="min-w-0 flex-1 break-words">
                  <span className="font-medium">{characterName(character, language)}</span>
                  {other && <span className={colors.muted}>{` (${other})`}</span>}
                  {series && <span className={colors.muted}>{` · ${series}`}</span>}
                </span>
                {character.count > 0 && (
                  <span className={cn('flex-shrink-0 text-xs tabular-nums', colors.muted)}>
                    {t('characters.pictureCount', { count: character.count })}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {showNoMatches && (
        <p
          role="status"
          className={cn(
            'text-sm',
            listAbove ? cn('absolute inset-x-0 bottom-full z-10 mb-1 rounded-lg border px-3 py-2', colors.list) : 'mt-1 px-1',
            colors.muted
          )}
        >
          {t('characters.noMatches')}
        </p>
      )}
    </div>
  );
};
