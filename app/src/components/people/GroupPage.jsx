import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, EyeOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useBackToClose } from '../../hooks/useBackToClose';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useRenderSteps } from '../../hooks/useRenderSteps';
import { cn } from '../../utils/cn';
import { formatNumber } from '../../utils/formatters';
import { Busy, Failed } from '../characters/window/UnknownSection';
import { iconButton, mutedText, plainButton, primaryButton } from '../characters/window/windowStyles';
import { FaceTile } from './FaceTile';
import { NameField } from './NameField';
import { pictureOfPath, sameName } from './peopleList';
import { useFailureText, usePhrases } from './peopleText';

const NONE = Object.freeze([]);

// Without a mouse the keyboard would cover the faces as soon as a page opens
const hasFinePointer = () => (window.matchMedia ? window.matchMedia('(pointer: fine)').matches : true);

const FaceCell = memo(function FaceCell({ face, number, ticked, onOpen, onToggle }) {
  const { t } = useTranslation('people');
  return (
    <li className="min-w-0">
      <FaceTile
        faceId={face.id}
        name={t('group.open', { number })}
        onOpen={() => onOpen(face)}
        ticked={ticked}
        tickShown
        onTick={() => onToggle(face)}
        tickLabel={t('group.choose', { number })}
      />
    </li>
  );
});

/**
 * One group of faces without a name, laid over its section: all the faces with ticks (the sure ones ticked), the name
 * field and Hide. A click on a face opens its photo. It loads the group itself and keeps the user's ticks when it loads
 * again.
 *  - `cache`, `version`: useGroupCache and the window's version
 *  - `person`: the person to fill in (a question's); `draft`: what was there before a change that failed
 *  - `people`: the rows of GET /people/list, to know a typed name that is taken
 *  - `onBack()`, `backLabel`; `onName(ids, target, label, draft)`; `onHide(ids, draft)`
 */
export function GroupPage({
  groupId, count, person, draft, cache, version, people, backLabel, onBack, onName, onHide, onOpenPicture,
}) {
  const { t } = useTranslation('people');
  const phrases = usePhrases();
  const failureText = useFailureText();
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState(() => {
    const faces = cache.peek(groupId);
    return { status: faces ? 'ready' : 'loading', faces: faces ?? NONE, code: null };
  });
  const [name, setName] = useState(() => draft?.name ?? person?.name ?? '');
  const [chosen, setChosen] = useState(() => draft?.chosen ?? person ?? null);
  // What the user ticked or unticked; every other face is ticked when it is sure
  const [choices, setChoices] = useState(() => draft?.choices ?? new Map());
  const headingRef = useRef(null);
  const inputRef = useRef(null);

  useEscapeKey(true, onBack);
  useBackToClose(true, onBack);

  // So that names can be typed one group after another
  useEffect(() => {
    const target = hasFinePointer() ? inputRef.current : headingRef.current;
    target?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    let current = true;
    cache.load(groupId, `${version}:${attempt}`).then((result) => {
      if (!current) return;
      if (result.ok) {
        setLoad({ status: result.faces.length > 0 ? 'ready' : 'gone', faces: result.faces, code: null });
      } else if (result.code === 'not_found') {
        setLoad({ status: 'gone', faces: NONE, code: null });
      } else {
        // Faces that are on screen stay when only loading them again failed
        setLoad((shown) => (shown.faces.length > 0 ? shown : { status: 'failed', faces: NONE, code: result.code }));
      }
    });
    return () => { current = false; };
  }, [cache, groupId, version, attempt]);

  const { faces } = load;
  const ready = load.status === 'ready';
  const isTicked = (face) => choices.get(face.id) ?? Boolean(face.sure);
  const ids = ready ? faces.filter(isTicked).map((face) => face.id) : NONE;
  const unsure = faces.some((face) => !face.sure);
  const toggle = useCallback((face) => setChoices((previous) => (
    new Map(previous).set(face.id, !(previous.get(face.id) ?? Boolean(face.sure)))
  )), []);
  const tickAll = (on) => setChoices(new Map(faces.map((face) => [face.id, on])));

  const facesRef = useRef(faces);
  useEffect(() => {
    facesRef.current = faces;
  });
  const open = useCallback((face) => {
    const byPath = new Map(facesRef.current.map((entry) => [entry.path, pictureOfPath(entry.path)]));
    const picture = byPath.get(face.path);
    if (picture) onOpenPicture?.(picture, [...byPath.values()]);
  }, [onOpenPicture]);

  const { limit, hasMore, sentinelRef } = useRenderSteps(faces.length, groupId);

  const typed = name.trim();
  // The person who has that name already: the taken suggestion, else one of the same name
  const match = typed
    ? (chosen && sameName(chosen.name, typed) ? chosen : people.find((entry) => sameName(entry.name, typed)))
    : null;
  const amount = { count: ids.length, formatted: formatNumber(ids.length) };
  let action;
  if (ids.length === 0) action = t('group.assignNone');
  else if (match) action = t('group.assignExisting', { ...amount, name: match.name });
  else if (typed) action = t('group.assignNew', { ...amount, name: typed });
  else action = t('group.assign', amount);
  const usable = ids.length > 0 && typed !== '';
  const keep = () => ({ name, chosen, choices });

  const submit = (event) => {
    event.preventDefault();
    if (!usable) return;
    onName(ids, match ? { person_id: match.id } : { name: typed }, match?.name ?? typed, keep());
  };

  const total = ready ? faces.length : count;

  return (
    <div data-testid="group-page" className="absolute inset-0 z-10 flex min-h-0 flex-col bg-white dark:bg-neutral-900">
      <div className="flex min-h-14 flex-shrink-0 flex-wrap items-center gap-2 border-b border-gray-100 px-3 py-2 pr-14 dark:border-neutral-800 sm:pl-4 sm:pr-16">
        <button type="button" onClick={onBack} aria-label={backLabel} title={backLabel} className={iconButton}>
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>
        <div className="min-w-0 flex-1">
          <h3 ref={headingRef} tabIndex={-1} className="truncate font-bold text-neutral-900 outline-none dark:text-white">{t('group.title')}</h3>
          {typeof total === 'number' && <p className={cn('text-xs', mutedText)}>{phrases.faces(total)}</p>}
        </div>
      </div>

      {/* Above the faces: the toast of the last group, with its Undo, is at the bottom while the next one is named */}
      {(ready || load.status === 'loading') && (
        <form onSubmit={submit} className="flex flex-shrink-0 flex-wrap items-center gap-2 border-b border-gray-200 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-900 sm:px-4">
          <NameField
            className="min-w-[10rem] flex-[1_1_12rem]"
            inputRef={inputRef}
            value={name}
            onChange={setName}
            onChoose={(entry) => {
              setName(entry.name);
              setChosen(entry);
            }}
          />
          <button type="submit" disabled={!usable} className={cn(primaryButton, 'min-w-0 max-w-full flex-[1_1_auto] [overflow-wrap:anywhere]')}>
            {action}
          </button>
          <button
            type="button"
            disabled={ids.length === 0}
            // The second click of a double click would hide the next group
            onClick={(event) => {
              if (event.detail <= 1) onHide(ids, keep());
            }}
            className={plainButton}
          >
            <EyeOff className="h-4 w-4" aria-hidden="true" />
            {t('group.hide')}
          </button>
        </form>
      )}

      <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
        {load.status === 'loading' && <Busy>{t('group.loading')}</Busy>}
        {load.status === 'failed' && (
          <Failed onRetry={() => setAttempt((value) => value + 1)}>{load.code ? failureText({ code: load.code }) : t('group.failed')}</Failed>
        )}
        {load.status === 'gone' && <p role="status" className={cn('py-12 text-center text-sm', mutedText)}>{t('group.gone')}</p>}
        {ready && (
          <>
            <div className="mb-3 flex flex-wrap items-center gap-2">
              <p className={cn('basis-full text-sm sm:min-w-[12rem] sm:flex-1 sm:basis-0', mutedText)}>{unsure ? t('group.unsure') : t('group.hint')}</p>
              <button type="button" onClick={() => tickAll(true)} className={plainButton}>{t('group.tickAll')}</button>
              <button type="button" onClick={() => tickAll(false)} className={plainButton}>{t('group.tickNone')}</button>
            </div>
            <ul aria-label={t('group.faces')} className="grid grid-cols-[repeat(auto-fill,minmax(88px,1fr))] gap-2 sm:grid-cols-[repeat(auto-fill,minmax(112px,1fr))]">
              {faces.slice(0, limit).map((face, index) => (
                <FaceCell key={face.id} face={face} number={index + 1} ticked={isTicked(face)} onOpen={open} onToggle={toggle} />
              ))}
            </ul>
            {hasMore && <div ref={sentinelRef} aria-hidden="true" className="h-px" />}
          </>
        )}
      </div>
    </div>
  );
}
