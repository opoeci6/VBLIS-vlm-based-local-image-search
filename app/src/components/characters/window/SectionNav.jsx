import { useRef } from 'react';
import { CircleHelp, Layers, UserRound, UserRoundPlus, UsersRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SelectMenu } from '../../common/SelectMenu';
import { SECTION_ALL, SECTION_MORE, SECTION_OWN, SECTION_UNKNOWN, seriesSection } from '../../../utils/characterList';
import { cn } from '../../../utils/cn';
import { formatNumber } from '../../../utils/formatters';
import { mutedText } from './windowStyles';

// The choice of what the window lists: All, Your characters, Unrecognized, May show more characters, then one entry
// per series, each with its number of characters (groups for Unrecognized, pictures for the next, nothing until
// they are loaded). A wide window shows them as a
// column of tabs on the left, a narrow one as one menu at the top.

const count = (value) => (typeof value === 'number' ? formatNumber(value) : '');

// [{ id, label, icon?, count }] of the top entries and of the series.
function useEntries({ canEdit, counts, series }) {
  const { t } = useTranslation('characters');
  const top = [
    { id: SECTION_ALL, label: t('nav.all'), icon: UsersRound, count: counts.all },
    { id: SECTION_OWN, label: t('nav.own'), icon: UserRound, count: counts.own },
    ...(canEdit ? [
      { id: SECTION_UNKNOWN, label: t('nav.unknown'), icon: CircleHelp, count: counts.unknown },
      { id: SECTION_MORE, label: t('nav.more'), icon: UserRoundPlus, count: counts.more },
    ] : []),
  ];
  const rows = series.map((entry) => ({ id: seriesSection(entry.id), label: entry.label, count: entry.count }));
  return { top, rows };
}

const Tab = ({ entry, selected, focusable, onSelect, onKeyDown, tabRef }) => (
  <button
    ref={tabRef}
    type="button"
    role="tab"
    aria-selected={selected}
    tabIndex={focusable ? 0 : -1}
    onClick={() => onSelect(entry.id)}
    onKeyDown={onKeyDown}
    className={cn(
      'flex min-h-10 w-full flex-shrink-0 items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm transition-colors',
      selected
        ? 'bg-indigo-50 font-semibold text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300'
        : 'text-neutral-600 hover:bg-gray-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-white'
    )}
  >
    {entry.icon && <entry.icon className="h-4 w-4 flex-shrink-0" aria-hidden="true" />}
    <span className="min-w-0 flex-1 truncate">{entry.label}</span>
    <span className="flex-shrink-0 text-xs font-normal tabular-nums opacity-70">{count(entry.count)}</span>
  </button>
);

// The column on the left. `section` is null while a search is on: then no tab is selected.
export function SectionTabs({ section, canEdit, counts, series, onSelect }) {
  const { t } = useTranslation('characters');
  const { top, rows } = useEntries({ canEdit, counts, series });
  const tabRefs = useRef({});
  const entries = [...top, ...rows];

  // Up and Down move between the tabs (wrapping), Home and End jump; the selection follows the focus.
  const onKeyDown = (event) => {
    const index = entries.findIndex((entry) => entry.id === section);
    let next;
    if (event.key === 'ArrowDown') next = (index + 1) % entries.length;
    else if (event.key === 'ArrowUp') next = (index - 1 + entries.length) % entries.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = entries.length - 1;
    else return;
    event.preventDefault();
    const id = entries[next].id;
    onSelect(id);
    tabRefs.current[id]?.focus();
  };

  const tab = (entry, index) => (
    <Tab
      key={entry.id}
      entry={entry}
      selected={entry.id === section}
      // One tab is in the tab order: the selected one, or the first while none is
      focusable={section === null ? index === 0 : entry.id === section}
      onSelect={onSelect}
      onKeyDown={onKeyDown}
      tabRef={(element) => { tabRefs.current[entry.id] = element; }}
    />
  );

  return (
    <div
      role="tablist"
      aria-orientation="vertical"
      aria-label={t('nav.label')}
      className="flex min-h-0 flex-1 flex-col"
    >
      {/* These stay in sight; only the series scroll */}
      <div role="presentation" className="flex flex-shrink-0 flex-col gap-0.5 pr-2">{top.map((entry, index) => tab(entry, index))}</div>
      {rows.length > 0 && (
        <>
          <p role="presentation" className={cn('mb-1 mt-4 px-3 text-[11px] font-bold uppercase tracking-wider', mutedText)}>{t('nav.series')}</p>
          <div role="presentation" className="custom-scrollbar flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto pr-2">
            {rows.map((entry, index) => tab(entry, top.length + index))}
          </div>
        </>
      )}
    </div>
  );
}

// The same choice as a menu, for a narrow window: a caption, an icon and the current choice with its count.
export function SectionMenu({ section, canEdit, counts, series, onSelect, className }) {
  const { t } = useTranslation('characters');
  const { top, rows } = useEntries({ canEdit, counts, series });
  const options = [
    ...top.map((entry) => ({ value: entry.id, label: entry.label, hint: count(entry.count) })),
    ...(rows.length > 0 ? [{ heading: true, label: t('nav.series') }] : []),
    ...rows.map((entry) => ({ value: entry.id, label: entry.label, hint: count(entry.count) })),
  ];
  return (
    <SelectMenu
      className={className}
      label={t('nav.menuLabel')}
      icon={Layers}
      value={section ?? ''}
      placeholder={t('nav.searching')}
      options={options}
      onChange={onSelect}
    />
  );
}
