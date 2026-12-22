import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Images, Merge, Pencil, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { cn } from '../../utils/cn';
import { formatNumber } from '../../utils/formatters';
import { Busy, Failed } from '../characters/window/UnknownSection';
import {
  dangerButton, errorText, iconButton, inputClass, mutedText, plainButton, primaryButton,
} from '../characters/window/windowStyles';
import { FaceMenu } from './FaceMenu';
import { FaceTile } from './FaceTile';
import { MergePanel } from './MergePanel';
import { PeoplePanel } from './PeoplePanel';
import { MAX_NAME_LENGTH, mergePeople, moveCounts, patchPerson } from './peopleList';
import { assignFaces, deletePerson, hideFaces, mergePerson, refuseFaces, renamePerson, setPersonCover } from './peopleRequests';
import { useFailureText, usePhrases, useSourceText } from './peopleText';
import { usePersonFaces } from './usePeopleData';

const TABS = ['all', 'confirmed', 'auto', 'maybe'];
const NONE = new Set();

// Enter belongs to the input method while it composes (Chinese, Japanese): not the answer yet.
const isComposing = (event) => event.nativeEvent?.isComposing === true || event.keyCode === 229;

// The faces of each tab as the person's counts say, for the tabs that are not loaded. "Maybe" faces are only
// suggested, so they are not part of All.
const countOf = (person, tab) => (tab === 'all' ? person.confirmed + person.auto : person[tab]);

function PersonTabs({ person, tab, total, onSelect }) {
  const { t } = useTranslation('people');
  const tabRefs = useRef({});
  const labels = { all: t('person.tabAll'), confirmed: t('person.tabConfirmed'), auto: t('person.tabAuto'), maybe: t('person.tabMaybe') };

  const onKeyDown = (event) => {
    const index = TABS.indexOf(tab);
    let next;
    if (event.key === 'ArrowRight') next = (index + 1) % TABS.length;
    else if (event.key === 'ArrowLeft') next = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = TABS.length - 1;
    else return;
    event.preventDefault();
    onSelect(TABS[next]);
    tabRefs.current[TABS[next]]?.focus();
  };

  return (
    <div role="tablist" aria-label={t('person.tabs')} className="custom-scrollbar flex flex-shrink-0 gap-1 overflow-x-auto border-b border-gray-100 px-3 py-2 dark:border-neutral-800 sm:px-4">
      {TABS.map((id) => {
        const selected = id === tab;
        const count = selected && total !== null ? total : countOf(person, id);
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
              'flex min-h-10 flex-shrink-0 items-center gap-2 whitespace-nowrap rounded-xl px-3 text-sm',
              selected
                ? 'bg-indigo-50 font-semibold text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300'
                : 'text-neutral-600 hover:bg-gray-100 dark:text-neutral-400 dark:hover:bg-neutral-800'
            )}
          >
            {labels[id]}
            {Number.isFinite(count) && <span className="text-xs font-normal tabular-nums opacity-70">{formatNumber(count)}</span>}
          </button>
        );
      })}
    </div>
  );
}

// One face of the grid. The callbacks keep their identity, so ticking one face does not draw the others again.
const FaceCell = memo(function FaceCell({
  face, number, name, canEdit, isCover, ticked, anyTicked, onOpen, onTick, onNot, onYes, onHide, onCover,
}) {
  const { t } = useTranslation('people');
  const sourceText = useSourceText();
  const openName = t('face.open', { number, name, source: sourceText(face.source) });
  const items = [
    { id: 'not', label: t('face.not', { name }), onSelect: () => onNot([face]) },
    ...(face.source !== 'you' ? [{ id: 'yes', label: t('face.yes', { name }), onSelect: () => onYes([face]) }] : []),
    ...(face.source !== 'maybe' && !isCover ? [{ id: 'cover', label: t('face.cover'), onSelect: () => onCover(face) }] : []),
    { id: 'hide', label: t('face.hide'), onSelect: () => onHide([face]) },
  ];
  return (
    <li className="min-w-0">
      <FaceTile
        faceId={face.id}
        // A viewer is not told who says so
        name={canEdit ? openName : t('face.openPlain', { number, name })}
        onOpen={() => onOpen(face)}
        source={canEdit ? face.source : undefined}
        ticked={ticked}
        tickShown={anyTicked}
        onTick={canEdit ? () => onTick(face.id) : undefined}
        tickLabel={t('face.choose', { number })}
      >
        {isCover && (
          <span className="pointer-events-none absolute bottom-1 right-1 max-w-[70%] truncate rounded-md bg-indigo-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
            {t('face.coverTag')}
          </span>
        )}
        {canEdit && <FaceMenu label={t('face.menu', { number })} items={items} />}
      </FaceTile>
      {canEdit && face.source === 'maybe' && (
        <div className="mt-1 flex gap-1">
          <button type="button" onClick={() => onYes([face])} aria-label={t('face.yesLabel', { number, name })} className={cn(plainButton, 'min-w-0 flex-1 px-1')}>
            {t('face.yesShort')}
          </button>
          <button type="button" onClick={() => onNot([face])} aria-label={t('face.noLabel', { number, name })} className={cn(plainButton, 'min-w-0 flex-1 px-1')}>
            {t('face.noShort')}
          </button>
        </div>
      )}
    </li>
  );
});

// The name as a heading, with a field in its place to change it. Esc leaves the field first.
function PersonName({ name, canEdit, onRename }) {
  const { t } = useTranslation('people');
  const [editing, setEditing] = useState(false);
  const [typed, setTyped] = useState('');
  const buttonRef = useRef(null);
  const wasEditing = useRef(false);
  const stop = () => setEditing(false);
  useEscapeKey(editing, stop);

  useEffect(() => {
    if (wasEditing.current && !editing) buttonRef.current?.focus();
    wasEditing.current = editing;
  }, [editing]);

  const save = (event) => {
    event.preventDefault();
    const next = typed.trim();
    stop();
    if (next && next !== name) onRename(next);
  };

  if (editing) {
    return (
      <form onSubmit={save} className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
        <input
          type="text"
          value={typed}
          maxLength={MAX_NAME_LENGTH}
          autoFocus
          aria-label={t('person.nameLabel')}
          onChange={(event) => setTyped(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && isComposing(event)) event.preventDefault();
          }}
          className={cn(inputClass, 'min-w-[8rem] flex-1')}
        />
        <button type="submit" disabled={!typed.trim()} className={primaryButton}>{t('person.save')}</button>
        <button type="button" onClick={stop} className={plainButton}>{t('common:cancel')}</button>
      </form>
    );
  }
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <h3 className="min-w-0 break-words font-bold text-neutral-900 dark:text-white">{name}</h3>
      {canEdit && (
        <button
          ref={buttonRef}
          type="button"
          onClick={() => {
            setTyped(name);
            setEditing(true);
          }}
          aria-label={t('person.rename')}
          title={t('person.rename')}
          className={iconButton}
        >
          <Pencil className="h-4 w-4" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/**
 * One person, in the window in place of the list: the name (renamed in place), Show photos, Merge with…, Delete person,
 * and the grid of their faces, 60 per request and the next ones when the end comes near, in tabs by who says so. A click
 * on a face opens the photo full size; whoever may edit corrects a face with its menu, or several with the ticks and the
 * footer. A viewer has only the grid.
 *  - `list`: usePeopleList (its row is the person, and changes show in it at once); `run`, `version`: usePeopleActions
 *  - `onBack()`, `onOpenPerson(id)`: the page of another person (after a merge)
 */
export function PersonPage({ personId, list, canEdit, run, version, onBack, onOpenPerson, onShowPeople, onOpenPicture }) {
  const { t } = useTranslation('people');
  const phrases = usePhrases();
  const failureText = useFailureText();
  const [chosenTab, setTab] = useState('all');
  const tab = canEdit ? chosenTab : 'all';
  const faces = usePersonFaces(personId, tab, version);
  const [ticked, setTicked] = useState(NONE);
  // 'merge' or 'delete' while that question is open
  const [panel, setPanel] = useState(null);
  // The person who already has the name that was typed
  const [sameName, setSameName] = useState(null);
  const [sentinel, setSentinel] = useState(null);

  const row = list.data?.people.find((entry) => entry.id === personId);
  const person = row ?? faces.person;
  const name = person?.name ?? '';

  // What the actions read when they run, so that their identity can stay
  const latest = useRef({});
  useEffect(() => {
    latest.current = { list, faces, person, tab };
  });

  const closePanel = useCallback(() => setPanel(null), []);

  // Faces that leave this person's tab (or, in All, only change who says so) show so at once, in the grid and in the
  // counts. `to`: what they become ('you'), or null when they leave the person.
  const changeFaces = useCallback((chosen, to) => {
    const { list: people, faces: grid, tab: openTab } = latest.current;
    const ids = new Set(chosen.map((face) => face.id));
    const stays = to !== null && (openTab === 'all' || openTab === 'confirmed');
    const restoreGrid = grid.mutate((shown) => {
      const rest = shown.faces.filter((face) => !ids.has(face.id));
      return stays
        ? { faces: shown.faces.map((face) => (ids.has(face.id) ? { ...face, source: to } : face)) }
        : { faces: rest, total: Math.max(0, shown.total - (shown.faces.length - rest.length)) };
    });
    const restoreList = people.mutate((data) => ({
      ...data, people: patchPerson(data.people, personId, (entry) => moveCounts(entry, chosen, to)),
    }));
    setTicked(NONE);
    return () => {
      restoreGrid();
      restoreList();
    };
  }, [personId]);

  const act = useCallback((chosen, to, send, sentence) => run({
    send: () => send(chosen.map((face) => face.id)),
    apply: () => changeFaces(chosen, to),
    message: () => sentence(chosen.length),
  }), [run, changeFaces]);

  const notThem = useCallback((chosen) => act(
    chosen, null, (ids) => refuseFaces(ids, personId),
    (count) => t('toast.refused', { count, formatted: formatNumber(count), name: latest.current.person?.name ?? '' }),
  ), [act, personId, t]);
  const yesThem = useCallback((chosen) => act(
    chosen, 'you', (ids) => assignFaces(ids, { person_id: personId }),
    (count) => t('toast.confirmed', { count, formatted: formatNumber(count), name: latest.current.person?.name ?? '' }),
  ), [act, personId, t]);
  const hide = useCallback((chosen) => act(
    chosen, null, hideFaces,
    (count) => t('toast.hidden', { count, formatted: formatNumber(count) }),
  ), [act, t]);

  const setCover = useCallback((face) => run({
    send: () => setPersonCover(personId, face.id),
    apply: () => latest.current.list.mutate((data) => ({
      ...data, people: patchPerson(data.people, personId, () => ({ cover: face.id })),
    })),
    message: () => t('toast.cover'),
  }), [run, personId, t]);

  const rename = useCallback((next) => {
    setSameName(null);
    return run({
      send: () => renamePerson(personId, next),
      apply: () => {
        const { list: people, faces: grid } = latest.current;
        const restoreList = people.mutate((data) => ({ ...data, people: patchPerson(data.people, personId, () => ({ name: next })) }));
        const restoreGrid = grid.mutate((shown) => (shown.person ? { person: { ...shown.person, name: next } } : {}));
        return () => {
          restoreList();
          restoreGrid();
        };
      },
      message: () => t('toast.renamed', { name: next }),
      failed: (result) => {
        if (result.code !== 'duplicate_name' || !result.data?.person) return false;
        setSameName(result.data.person);
        return true;
      },
    });
  }, [run, personId, t]);

  const merge = (source, into) => {
    const current = person;
    setPanel(null);
    setSameName(null);
    run({
      send: () => mergePerson(source.id, into.id),
      apply: () => {
        const restore = latest.current.list.mutate((data) => ({ ...data, people: mergePeople(data.people, source, into) }));
        setTicked(NONE);
        if (into.id !== current.id) onOpenPerson(into.id);
        return () => {
          restore();
          if (into.id !== current.id) onOpenPerson(current.id);
        };
      },
      message: () => t('toast.merged', { from: source.name, into: into.name }),
    });
  };

  const remove = () => {
    const deleted = name;
    setPanel(null);
    run({
      send: () => deletePerson(personId),
      apply: () => {
        const restore = list.mutate((data) => ({ ...data, people: data.people.filter((entry) => entry.id !== personId) }));
        onBack();
        return () => {
          restore();
          onOpenPerson(personId);
        };
      },
      message: () => t('toast.deleted', { name: deleted }),
    });
  };

  // The photos of the faces shown, each once, for the full-size view to step through
  const open = useCallback((face) => {
    const byPath = new Map();
    for (const entry of latest.current.faces.faces) {
      if (entry.picture?.path && !byPath.has(entry.picture.path)) byPath.set(entry.picture.path, entry.picture);
    }
    const picture = byPath.get(face.picture?.path);
    if (picture) onOpenPicture?.(picture, [...byPath.values()]);
  }, [onOpenPicture]);

  const toggleTick = useCallback((id) => setTicked((previous) => {
    const next = new Set(previous);
    if (!next.delete(id)) next.add(id);
    return next;
  }), []);

  const selectTab = (next) => {
    setTab(next);
    setTicked(NONE);
  };

  // Near the end of the grid: the next page. Without IntersectionObserver (an old browser) the button does it.
  const observable = typeof IntersectionObserver !== 'undefined';
  const { next, more, loadMore } = faces;
  useEffect(() => {
    if (!observable || !sentinel || next === null || more !== 'idle') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMore();
    }, { rootMargin: '600px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [observable, sentinel, next, more, loadMore]);

  const chosen = faces.faces.filter((face) => ticked.has(face.id));
  const unconfirmed = chosen.filter((face) => face.source !== 'you');
  const loaded = faces.status === 'ready' || faces.faces.length > 0;
  const emptyText = { all: t('person.emptyAll'), confirmed: t('person.emptyConfirmed'), auto: t('person.emptyAuto'), maybe: t('person.emptyMaybe') };

  let body;
  if (faces.status === 'failed' && faces.code === 'not_found') {
    body = <p className={cn('py-12 text-center text-sm', mutedText)}>{t('person.gone')}</p>;
  } else if (faces.status === 'failed' && faces.faces.length === 0) {
    body = <Failed onRetry={faces.reload}>{faces.code ? failureText({ code: faces.code }) : t('person.failed')}</Failed>;
  } else if (!loaded) {
    body = <Busy>{t('person.loading')}</Busy>;
  } else {
    body = (
      <>
        {faces.status === 'failed' && (
          <div role="alert" className="mb-4 flex flex-wrap items-center gap-3">
            <p className={errorText}>{t('person.failed')}</p>
            <button type="button" onClick={faces.reload} className={plainButton}>{t('common:retry')}</button>
          </div>
        )}
        {faces.faces.length === 0 && next === null ? (
          <p className={cn('py-12 text-center text-sm', mutedText)}>{emptyText[tab]}</p>
        ) : (
          <ul aria-label={t('person.faces')} className="grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-2 sm:grid-cols-[repeat(auto-fill,minmax(120px,1fr))]">
            {faces.faces.map((face, index) => (
              <FaceCell
                key={face.id}
                face={face}
                number={index + 1}
                name={name}
                canEdit={canEdit}
                isCover={person?.cover === face.id}
                ticked={ticked.has(face.id)}
                anyTicked={chosen.length > 0}
                onOpen={open}
                onTick={toggleTick}
                onNot={notThem}
                onYes={yesThem}
                onHide={hide}
                onCover={setCover}
              />
            ))}
          </ul>
        )}
        {next !== null && more === 'idle' && <div ref={setSentinel} aria-hidden="true" className="h-px" />}
        {more === 'loading' && <Busy>{t('person.loading')}</Busy>}
        {next !== null && (more === 'failed' || (!observable && more === 'idle')) && (
          <div role={more === 'failed' ? 'alert' : undefined} className="mt-4 flex flex-wrap items-center justify-center gap-3">
            {more === 'failed' && <p className={errorText}>{t('person.failed')}</p>}
            <button type="button" onClick={loadMore} className={plainButton}>
              {more === 'failed' ? t('common:retry') : t('person.more')}
            </button>
          </div>
        )}
      </>
    );
  }

  const gone = faces.code === 'not_found' && faces.status === 'failed';

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-shrink-0 flex-wrap items-center gap-2 border-b border-gray-100 px-3 py-2 pr-14 dark:border-neutral-800 sm:pl-4 sm:pr-16">
        <button type="button" onClick={onBack} aria-label={t('person.back')} title={t('person.back')} className={iconButton}>
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>
        <div className="min-w-0 flex-1">
          {person && !gone && <PersonName name={name} canEdit={canEdit} onRename={rename} />}
          {person && !gone && <p className={cn('text-xs', mutedText)}>{phrases.photos(person.photos)}</p>}
        </div>
      </div>
      {person && !gone && (
        <div className="flex flex-shrink-0 flex-wrap items-center gap-2 px-3 pt-2 sm:px-4">
          <button type="button" onClick={() => onShowPeople?.([person])} className={primaryButton}>
            <Images className="h-4 w-4" aria-hidden="true" />
            {t('person.showPhotos')}
          </button>
          {canEdit && (
            <>
              <button type="button" onClick={() => setPanel('merge')} className={plainButton}>
                <Merge className="h-4 w-4" aria-hidden="true" />
                {t('person.merge')}
              </button>
              <button type="button" onClick={() => setPanel('delete')} className={plainButton}>
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                {t('person.delete')}
              </button>
            </>
          )}
        </div>
      )}
      {canEdit && person && !gone && (
        <PersonTabs person={person} tab={tab} total={faces.status === 'ready' ? faces.total : null} onSelect={selectTab} />
      )}

      <div aria-busy={faces.status === 'loading'} className="custom-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
        {body}
      </div>

      {canEdit && chosen.length > 0 && (
        <div role="group" aria-label={t('selection.label')} className="flex flex-shrink-0 flex-wrap items-center gap-2 border-t border-gray-200 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-900 sm:px-4">
          <p role="status" className={cn('min-w-0 flex-1 text-sm', mutedText)}>
            {t('selection.count', { count: chosen.length, formatted: formatNumber(chosen.length) })}
          </p>
          {unconfirmed.length > 0 && (
            <button type="button" onClick={() => yesThem(unconfirmed)} className={primaryButton}>{t('face.yes', { name })}</button>
          )}
          <button type="button" onClick={() => notThem(chosen)} className={plainButton}>{t('face.not', { name })}</button>
          <button type="button" onClick={() => hide(chosen)} className={plainButton}>{t('selection.hide')}</button>
          <button type="button" onClick={() => setTicked(NONE)} className={plainButton}>{t('selection.clear')}</button>
        </div>
      )}

      {panel === 'merge' && person && <MergePanel person={person} onMerge={merge} onClose={closePanel} />}
      {panel === 'delete' && person && (
        <PeoplePanel title={t('delete.title', { name })} role="alertdialog" onClose={closePanel}>
          <p className="text-sm text-neutral-800 dark:text-neutral-200">{t('delete.text')}</p>
          <div className="flex gap-2">
            <button type="button" onClick={remove} className={cn(dangerButton, 'flex-1')}>{t('delete.yes')}</button>
            <button type="button" autoFocus onClick={closePanel} className={cn(plainButton, 'flex-1')}>{t('common:cancel')}</button>
          </div>
        </PeoplePanel>
      )}
      {sameName && person && (
        <PeoplePanel title={t('duplicate.title', { name: sameName.name })} role="alertdialog" onClose={() => setSameName(null)}>
          <p className="break-words text-sm text-neutral-800 dark:text-neutral-200">
            {t('duplicate.text', { from: name, into: sameName.name })}
          </p>
          <div className="flex gap-2">
            <button type="button" onClick={() => merge(person, sameName)} className={cn(primaryButton, 'flex-1')}>{t('duplicate.merge')}</button>
            <button type="button" autoFocus onClick={() => setSameName(null)} className={cn(plainButton, 'flex-1')}>{t('common:cancel')}</button>
          </div>
        </PeoplePanel>
      )}
    </div>
  );
}
