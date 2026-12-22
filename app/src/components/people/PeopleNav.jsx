import { useRef } from 'react';
import { CircleHelp, EyeOff, Layers, MessageCircleQuestion, UsersRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SelectMenu } from '../common/SelectMenu';
import { cn } from '../../utils/cn';
import { formatNumber } from '../../utils/formatters';

// The choice of what the People window shows. A wide window has a column of tabs on the left, a narrow one a menu at
// the top. `sections` are the ids to offer, in order; `counts` a number per id (nothing while it is unknown).

const ICONS = { people: UsersRound, unnamed: CircleHelp, questions: MessageCircleQuestion, hidden: EyeOff };

const count = (value) => (typeof value === 'number' ? formatNumber(value) : '');

function useLabels() {
  const { t } = useTranslation('people');
  return {
    people: t('nav.people'),
    unnamed: t('nav.unnamed'),
    questions: t('nav.questions'),
    hidden: t('nav.hidden'),
  };
}

export function PeopleTabs({ sections, section, counts, onSelect }) {
  const { t } = useTranslation('people');
  const labels = useLabels();
  const tabRefs = useRef({});

  // Up and Down move between the tabs (wrapping), Home and End jump; the selection follows the focus.
  const onKeyDown = (event) => {
    const index = sections.indexOf(section);
    let next;
    if (event.key === 'ArrowDown') next = (index + 1) % sections.length;
    else if (event.key === 'ArrowUp') next = (index - 1 + sections.length) % sections.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = sections.length - 1;
    else return;
    event.preventDefault();
    onSelect(sections[next]);
    tabRefs.current[sections[next]]?.focus();
  };

  return (
    <div role="tablist" aria-orientation="vertical" aria-label={t('nav.label')} className="flex flex-col gap-0.5 pr-2">
      {sections.map((id) => {
        const Icon = ICONS[id];
        const selected = id === section;
        return (
          <button
            key={id}
            ref={(element) => { tabRefs.current[id] = element; }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onSelect(id)}
            onKeyDown={onKeyDown}
            className={cn(
              'flex min-h-10 w-full flex-shrink-0 items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm transition-colors',
              selected
                ? 'bg-indigo-50 font-semibold text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300'
                : 'text-neutral-600 hover:bg-gray-100 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-white'
            )}
          >
            <Icon className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{labels[id]}</span>
            <span className="flex-shrink-0 text-xs font-normal tabular-nums opacity-70">{count(counts[id])}</span>
          </button>
        );
      })}
    </div>
  );
}

export function PeopleMenu({ sections, section, counts, onSelect, className }) {
  const { t } = useTranslation('people');
  const labels = useLabels();
  return (
    <SelectMenu
      className={className}
      label={t('nav.menuLabel')}
      icon={Layers}
      value={section}
      options={sections.map((id) => ({ value: id, label: labels[id], hint: count(counts[id]) }))}
      onChange={onSelect}
    />
  );
}
