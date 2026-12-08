import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';
import { formatNumber } from '../../utils/formatters';
import { characterName, characterOtherName, seriesLine } from '../../utils/characterNames';

// One line per suggestion: "才羽绿 (Midori) · 蔚蓝档案 · 23 张图片".
function useSuggestionLine() {
  const { t, i18n } = useTranslation('search');
  return (suggestion) => {
    const name = characterName(suggestion, i18n.language) || suggestion.id;
    const other = characterOtherName(suggestion, i18n.language);
    const count = Number(suggestion.count) || 0;
    return {
      title: other ? `${name} (${other})` : name,
      rest: [
        seriesLine(suggestion.series, i18n.language),
        t('characters.pictures', { count, formatted: formatNumber(count) }),
      ].filter(Boolean).join(' · '),
    };
  };
}

// The suggestions under the search box (the options of its combobox). `activeIndex` is the highlighted row, -1 for none.
// The rows are buttons that keep the focus in the box (a press on one must not blur it before the click lands).
export const CharacterSuggestionList = ({ id, rows, activeIndex, onPick }) => {
  const { t } = useTranslation('search');
  const describe = useSuggestionLine();
  const activeRowRef = useRef(null);
  // Only the arrow keys highlight a row: on a low window they can leave the part of the list that is on screen.
  useEffect(() => {
    if (activeIndex >= 0) activeRowRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [activeIndex]);
  return (
    <div
      id={id}
      role="listbox"
      aria-label={t('characters.suggestionsLabel')}
      // Under the Filters panel (z-60) and the dialogs, over the page.
      className="absolute left-0 right-0 top-full z-50 mt-1 max-h-[min(20rem,50dvh)] overflow-y-auto overscroll-contain custom-scrollbar rounded-2xl border border-gray-200 bg-white p-1 text-neutral-900 shadow-2xl dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
    >
      {rows.map((row, index) => {
        const { title, rest } = describe(row);
        const active = index === activeIndex;
        return (
          <button
            key={row.id}
            ref={active ? activeRowRef : undefined}
            id={`${id}-option-${index}`}
            type="button"
            role="option"
            aria-selected={active}
            tabIndex={-1}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onPick(row)}
            className={cn(
              // char-option: the terminal look inverts the highlighted row (index.css)
              'char-option flex min-h-[44px] w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-0.5 rounded-xl border-l-4 px-3 py-2 text-left text-sm sm:min-h-[36px] sm:py-1.5',
              active
                ? 'border-indigo-500 bg-indigo-50 font-semibold dark:bg-indigo-500/20'
                : 'border-transparent hover:bg-gray-50 dark:hover:bg-neutral-800'
            )}
          >
            <span className="min-w-0 break-words font-semibold">{title}</span>
            {rest && <span className="min-w-0 break-words text-xs font-normal text-neutral-500 dark:text-neutral-400">{`· ${rest}`}</span>}
          </button>
        );
      })}
    </div>
  );
};
