import { memo, useEffect, useRef } from 'react';
import { Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SelectMenu } from '../common/SelectMenu';
import { useRenderSteps } from '../../hooks/useRenderSteps';
import { cn } from '../../utils/cn';
import { formatNumber } from '../../utils/formatters';
import { Busy, Failed } from '../characters/window/UnknownSection';
import { errorText, inputClass, mutedText, plainButton, primaryButton } from '../characters/window/windowStyles';
import { FaceTile } from './FaceTile';
import { MAX_PEOPLE, SORTS } from './peopleList';
import { useFailureText, usePhrases } from './peopleText';

// A person as a card: the cover face, the name and the number of photos; the tick chooses them for a search.
const PersonCard = memo(function PersonCard({ person, photos, chosen, anyChosen, full, onOpen, onToggle }) {
  const { t } = useTranslation('people');
  return (
    // The group of the tile's tick: the name button lies over the picture, so the card is what is hovered
    <div className="group/face relative min-w-0">
      <FaceTile
        size="card"
        faceId={person.cover}
        ticked={chosen}
        tickShown={anyChosen}
        tickDisabled={full && !chosen}
        onTick={() => onToggle(person.id)}
        tickLabel={t('card.choose', { name: person.name })}
      />
      {/* Over the whole card but under the tick: the picture and the name open the person */}
      <button
        type="button"
        onClick={() => onOpen(person.id)}
        className="block w-full min-w-0 rounded-b-xl text-left outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-4 focus-visible:after:ring-indigo-500/30"
      >
        <span className="mt-1.5 block truncate px-0.5 text-[13px] font-semibold text-neutral-900 dark:text-neutral-100">{person.name}</span>
        <span className={cn('block px-0.5 text-xs', mutedText)}>{photos}</span>
      </button>
    </div>
  );
});

/**
 * Why there is no one in the list yet, and what to do. `status`: the answer of GET /people/status (null for a viewer
 * and until it has arrived). `onName`: goes to "Who is this?", absent when that section can't be opened.
 */
export function PeopleEmpty({ canEdit, status, groups, onName }) {
  const { t } = useTranslation('people');
  const scan = status?.scan;
  let text = t('empty.none');
  if (!canEdit) {
    text = t('empty.viewer');
  } else if (groups > 0) {
    text = t('empty.nameThem');
  } else if (scan?.state === 'paused') {
    text = t('empty.paused');
  } else if (scan?.state === 'queued' || scan?.state === 'running' || scan?.pending > 0) {
    text = t('empty.searching');
  } else if (status && status.faces === 0) {
    text = t('empty.noFaces');
  } else if (status) {
    text = t('empty.noGroups');
  }
  const progress = canEdit && !(groups > 0) && scan?.state === 'running' && scan.total > 0;
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-3 py-12 text-center">
      <p className="font-bold text-neutral-900 dark:text-white">{t('empty.title')}</p>
      <p className={cn('text-sm', mutedText)}>{text}</p>
      {progress && (
        <p className={cn('text-xs', mutedText)}>
          {t('empty.progress', { done: formatNumber(scan.done), total: formatNumber(scan.total) })}
        </p>
      )}
      {canEdit && groups > 0 && onName && (
        <button type="button" onClick={onName} className={primaryButton}>{t('empty.name')}</button>
      )}
    </div>
  );
}

// The people chosen for a search, as chips with an x, and the buttons that go on: Clear, Show photos.
function ChosenFooter({ chosen, onRemove, onClear, onShow }) {
  const { t } = useTranslation('people');
  return (
    <div className="flex flex-shrink-0 flex-wrap items-center gap-2 border-t border-gray-200 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-900 sm:px-4">
      <ul aria-label={t('footer.chosen')} className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {chosen.map((person) => (
          <li
            key={person.id}
            className="inline-flex max-w-full items-center gap-1 rounded-full border border-indigo-200 bg-indigo-50 py-0.5 pl-3 pr-0.5 text-xs font-semibold text-indigo-700 dark:border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-200"
          >
            <span className="truncate">{person.name}</span>
            <button
              type="button"
              aria-label={t('footer.remove', { name: person.name })}
              title={t('footer.remove', { name: person.name })}
              onClick={() => onRemove(person.id)}
              className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-full hover:bg-indigo-100 dark:hover:bg-indigo-500/30 sm:h-7 sm:w-7"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </li>
        ))}
        {chosen.length > 1 && <li className={cn('text-xs', mutedText)}>{t('footer.together')}</li>}
        {chosen.length >= MAX_PEOPLE && <li className={cn('text-xs', mutedText)}>{t('footer.limit', { max: MAX_PEOPLE })}</li>}
      </ul>
      <button type="button" className={plainButton} onClick={onClear}>{t('footer.clear')}</button>
      <button type="button" className={primaryButton} onClick={() => onShow(chosen)}>{t('footer.show')}</button>
    </div>
  );
}

/**
 * The People section: a search by name, the sort, the cards and, while people are chosen, the footer. `list` is
 * usePeopleList, `shown` its people after the search and the sort, `chosen` the chosen rows.
 */
export function PeopleListSection({
  menu, list, shown, find, onFind, sort, onSort, chosen, onToggle, onClear, onShow, onOpen, canEdit, status, onName,
}) {
  const { t } = useTranslation('people');
  const failureText = useFailureText();
  const phrases = usePhrases();
  const scrollRef = useRef(null);
  const { limit, hasMore, sentinelRef } = useRenderSteps(shown.length, `${find}|${sort}`);
  const chosenIds = new Set(chosen.map((person) => person.id));
  const full = chosen.length >= MAX_PEOPLE;
  const sortLabels = { photos: t('sort.photos'), name: t('sort.name') };

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [find, sort]);

  let body;
  if (!list.data) {
    body = list.status === 'failed'
      ? <Failed onRetry={list.reload}>{list.code ? failureText({ code: list.code }) : t('list.failed')}</Failed>
      : <Busy>{t('list.loading')}</Busy>;
  } else if (list.data.people.length === 0) {
    body = <PeopleEmpty canEdit={canEdit} status={status} groups={list.data.groups} onName={onName} />;
  } else if (shown.length === 0) {
    body = <p className={cn('py-12 text-center text-sm', mutedText)}>{t('list.noMatch', { text: find.trim() })}</p>;
  } else {
    body = (
      <div className="grid grid-cols-[repeat(auto-fill,minmax(104px,1fr))] gap-x-3 gap-y-4 sm:grid-cols-[repeat(auto-fill,minmax(128px,1fr))]">
        {shown.slice(0, limit).map((person) => (
          <PersonCard
            key={person.id}
            person={person}
            photos={phrases.photos(person.photos)}
            chosen={chosenIds.has(person.id)}
            anyChosen={chosen.length > 0}
            full={full}
            onOpen={onOpen}
            onToggle={onToggle}
          />
        ))}
      </div>
    );
  }

  return (
    <>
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
        <SelectMenu
          className="w-44 max-md:flex-1"
          ariaLabel={t('toolbar.sort')}
          value={sort}
          options={SORTS.map((id) => ({ value: id, label: sortLabels[id] }))}
          onChange={onSort}
          align="right"
        />
      </div>
      <div ref={scrollRef} aria-busy={list.status === 'loading'} className="custom-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
        {list.data && list.status === 'failed' && (
          <div role="alert" className="mb-4 flex flex-wrap items-center gap-3">
            <p className={errorText}>{t('list.refreshFailed')}</p>
            <button type="button" onClick={list.reload} className={plainButton}>{t('common:retry')}</button>
          </div>
        )}
        {body}
        {hasMore && <div ref={sentinelRef} aria-hidden="true" className="h-px" />}
      </div>
      {chosen.length > 0 && <ChosenFooter chosen={chosen} onRemove={onToggle} onClear={onClear} onShow={onShow} />}
    </>
  );
}
