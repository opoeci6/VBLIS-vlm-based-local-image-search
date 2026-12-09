import { memo } from 'react';
import { Check, Info } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useMarqueeActive } from '../../../hooks/useMarqueeActive';
import { cn } from '../../../utils/cn';
import { formatNumber } from '../../../utils/formatters';
import { nameOf, otherNames, seriesLabel } from '../../../utils/characterList';
import { prefersReducedMotion } from '../../../utils/reducedMotion';
import { Marquee } from '../../common/Marquee';
import { CharacterThumb, Tick } from './CharacterThumb';
import { headingClass, mutedText } from './windowStyles';

// With less motion nothing scrolls, so the full text goes in a tooltip instead.
const fullText = (...lines) => (prefersReducedMotion() ? lines.filter(Boolean).join('\n') || undefined : undefined);

// A character as a card of the grid. Memoized: a click changes one card, and with thousands of characters the rest
// must not draw again. So the props are plain values and callbacks that keep their identity. A name or series that
// does not fit scrolls while the card is hovered or has keyboard focus (and never otherwise).
export const CharacterCard = memo(function CharacterCard({ character, name, series, selected, disabled, onToggle, onDetails, className }) {
  const { t } = useTranslation('characters');
  const { active, events } = useMarqueeActive();
  return (
    <div className={cn('group/card relative min-w-0', className)} {...events}>
      <button
        type="button"
        aria-pressed={selected}
        disabled={disabled}
        onClick={() => onToggle(character)}
        title={fullText(name, series)}
        className="block w-full min-w-0 rounded-xl text-left outline-none focus-visible:ring-4 focus-visible:ring-indigo-500/30 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <span className={cn('relative block aspect-[3/4] w-full overflow-hidden rounded-xl bg-gray-100 dark:bg-neutral-800', selected && 'ring-[3px] ring-indigo-500')}>
          <CharacterThumb preview={character.preview} />
          {selected && <Tick on className="absolute left-2 top-2" />}
          {character.own && (
            <span className="absolute bottom-2 left-2 rounded-md bg-black/60 px-1.5 py-0.5 text-[10px] font-bold text-white">{t('card.yours')}</span>
          )}
        </span>
        <Marquee active={active} text={name} className="mt-1.5 px-0.5 text-[13px] font-semibold text-neutral-900 dark:text-neutral-100" />
        {/* The count stays in view: only the series scrolls, in its own span */}
        <span className={cn('flex px-0.5 text-xs', mutedText)}>
          {series && <Marquee active={active} text={series} />}
          {series && <span className="flex-shrink-0 whitespace-pre">{' · '}</span>}
          <span className="flex-shrink-0">{formatNumber(character.count)}</span>
        </span>
      </button>
      <button
        type="button"
        onClick={() => onDetails(character.id)}
        title={t('card.details')}
        aria-label={t('card.detailsOf', { name })}
        // On hover and focus, always on a touch screen (which has no hover)
        className="absolute right-2 top-2 flex h-8 w-8 items-center justify-center rounded-lg bg-black/55 text-white opacity-0 transition-opacity hover:bg-black/75 focus-visible:opacity-100 group-hover/card:opacity-100 max-sm:h-10 max-sm:w-10 [@media(hover:none)]:opacity-100"
      >
        <Info className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
});

// A character as a row of the list.
export const CharacterRow = memo(function CharacterRow({ character, name, series, selected, disabled, onToggle, onDetails }) {
  const { t, i18n } = useTranslation('characters');
  const { active, events } = useMarqueeActive();
  const others = [...new Set([...otherNames(character, i18n.language), ...(character.mine ?? [])])].slice(0, 3).join(', ');
  return (
    <div className="flex items-center gap-1" {...events}>
      <button
        type="button"
        aria-pressed={selected}
        disabled={disabled}
        onClick={() => onToggle(character)}
        title={fullText(name, others, series)}
        className={cn(
          'flex min-h-12 min-w-0 flex-1 items-center gap-3 rounded-xl px-2 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50',
          selected ? 'bg-indigo-50 dark:bg-indigo-500/15' : 'hover:bg-gray-100 dark:hover:bg-neutral-800'
        )}
      >
        <span className="relative h-12 w-12 flex-shrink-0 overflow-hidden rounded-lg bg-gray-100 dark:bg-neutral-800">
          <CharacterThumb preview={character.preview} />
          {selected && (
            <span className="absolute inset-0 flex items-center justify-center bg-indigo-600/60">
              <Check className="h-5 w-5 text-white" strokeWidth={3} aria-hidden="true" />
            </span>
          )}
        </span>
        <span className="min-w-0 flex-1">
          <Marquee active={active} text={name} className="text-sm font-semibold text-neutral-900 dark:text-neutral-100" />
          <Marquee active={active} text={others} className={cn('text-xs', mutedText)} />
        </span>
        <span className="hidden w-48 flex-shrink-0 lg:block">
          <Marquee active={active} text={series} className={cn('text-xs', mutedText)} />
        </span>
        <span className={cn('w-16 flex-shrink-0 text-right text-sm tabular-nums', mutedText)}>{formatNumber(character.count)}</span>
      </button>
      <button
        type="button"
        onClick={() => onDetails(character.id)}
        title={t('card.details')}
        aria-label={t('card.detailsOf', { name })}
        className={cn('flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-lg hover:bg-gray-100 dark:hover:bg-neutral-800', mutedText)}
      >
        <Info className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
});

const GRID = 'grid grid-cols-[repeat(auto-fill,minmax(104px,1fr))] gap-x-3 gap-y-4 sm:grid-cols-[repeat(auto-fill,minmax(128px,1fr))]';
const FLOW = 'flex flex-wrap gap-x-3 gap-y-4';
const FLOW_CELL = 'w-[104px] sm:w-[128px]';

const SectionHeading = ({ section }) => {
  const { t } = useTranslation('characters');
  const text = {
    own: t('nav.own'),
    found: t('sections.found'),
    noSeries: t('sections.noSeries'),
  }[section.kind] ?? section.label;
  return (
    <h3 className={headingClass}>
      {text}
      <span className={cn('text-xs font-normal', mutedText)}>{formatNumber(section.count)}</span>
    </h3>
  );
};

// The sections of `buildSections`, as cards or rows. Own characters grouped by series ("flow") sit beside each other
// in the grid; every other section is a block of its own.
export function CharacterSections({ sections, view, selectedIds, full, onToggle, onDetails, showSeries, seriesById }) {
  const { i18n } = useTranslation('characters');
  const language = i18n.language;
  const flow = view === 'grid' && sections.some((section) => section.kind === 'series' || section.kind === 'noSeries');

  const items = (section) => section.items.map((character) => {
    const selected = selectedIds.has(character.id);
    const props = {
      character,
      name: nameOf(character, language),
      series: showSeries ? seriesLabel(character, seriesById, language) : '',
      selected,
      disabled: full && !selected,
      onToggle,
      onDetails,
    };
    return view === 'grid'
      ? <CharacterCard key={character.id} {...props} className={flow ? FLOW_CELL : undefined} />
      : <CharacterRow key={character.id} {...props} />;
  });

  return (
    <div className={flow ? 'flex flex-wrap items-start gap-x-6 gap-y-7' : 'space-y-7'}>
      {sections.map((section) => (
        <section key={section.key} className="min-w-0 max-w-full">
          {section.kind && <SectionHeading section={section} />}
          <div className={view === 'grid' ? (flow ? FLOW : GRID) : 'space-y-0.5'}>{items(section)}</div>
        </section>
      ))}
    </div>
  );
}
