import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';
import { formatNumber } from '../../utils/formatters';
import { Busy, Failed } from '../characters/window/UnknownSection';
import { errorText, mutedText, plainButton, primaryButton } from '../characters/window/windowStyles';
import { Announcer } from './Announcer';
import { FaceTile } from './FaceTile';
import { GroupPage } from './GroupPage';
import { SectionHeader } from './SectionHeader';
import { faceCropUrl, fetchQuestions } from './peopleRequests';
import { useFailureText } from './peopleText';
import { useGroupActions } from './useGroupActions';
import { useGroupCache, usePeoplePages } from './usePeopleData';

// A group that was refused can come back as a question for another person: that is another question
const keyOf = (question) => `${question.group_id}|${question.person.id}`;
const idOfFace = (face) => (typeof face === 'string' ? face : face.id);
// Faces of the group shown in a question
const SHOWN = 12;
// The questions after the current one that are prepared
const AHEAD = 3;
// With fewer unanswered questions than this left, the next page is asked for
const LOW = 5;

// Where Y, N and the arrow keys mean something else
const hasOwnKeys = (target) => Boolean(target?.closest?.(
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="menu"], [role="listbox"]'
));

const Key = ({ children }) => (
  <kbd aria-hidden="true" className="ml-1 hidden rounded border border-current px-1.5 font-mono text-[11px] font-normal opacity-70 md:inline">
    {children}
  </kbd>
);

const Faces = ({ label, faces, columns }) => (
  <ul aria-label={label} className={cn('grid gap-1.5', columns)}>
    {faces.map((id, index) => (
      <li key={id} className="min-w-0"><FaceTile faceId={id} name={`${label} ${index + 1}`} /></li>
    ))}
  </ul>
);

/**
 * "Is this also…?": the groups VBLIS asks about, one at a time (owner only). Yes adds the whole group to the person, No
 * says it is not them, "I'm not sure" puts the question at the end without sending anything. Y, N and the right arrow do
 * the same. "Look at the faces" opens the group with the person filled in. The props are those of UnnamedSection, with
 * `count` the number of questions and `groups` the number of groups without a name.
 */
export function QuestionsSection({ menu, count, groups, people = [], version = 0, run, onOpenPicture, onGo }) {
  const { t } = useTranslation('people');
  const failureText = useFailureText();
  const actions = useGroupActions();
  const list = usePeoplePages(fetchQuestions, 'questions', keyOf, version);
  const cache = useGroupCache();
  const [shownKey, setShownKey] = useState(null);
  // A question an Undo brought back: the current one as soon as it is in the list again
  const [backKey, setBackKey] = useState(null);
  const [skipped, setSkipped] = useState([]);
  const [answered, setAnswered] = useState(0);
  // The group that is open: { id, count, person, key, draft }
  const [open, setOpen] = useState(null);
  const rootRef = useRef(null);
  const headingRef = useRef(null);

  const { items } = list;
  const byKey = new Map(items.map((question) => [keyOf(question), question]));
  const later = skipped.filter((key) => byKey.has(key));
  const queue = [...items.filter((question) => !later.includes(keyOf(question))), ...later.map((key) => byKey.get(key))];
  // The question on screen stays the same while the list loads again
  const current = byKey.get(backKey) ?? byKey.get(shownKey) ?? queue[0] ?? null;
  const currentKey = current ? keyOf(current) : null;
  if (currentKey !== null && currentKey !== shownKey) setShownKey(currentKey);

  const total = answered + Math.max(list.total, items.length);
  const number = Math.min(total, answered + 1 + later.filter((key) => key !== currentKey).length);
  const ask = current ? t('questions.ask', { name: current.person.name }) : '';

  const { next: nextPage, loadMore, more } = list;
  const unskipped = items.length - later.length;
  useEffect(() => {
    if (nextPage !== null && more === 'idle' && unskipped < LOW) loadMore();
  }, [nextPage, more, unskipped, loadMore]);

  // The next questions are ready before they are asked: their pictures, and every face of a large group
  const ahead = current ? [current, ...queue.filter((question) => question !== current).slice(0, AHEAD)] : [];
  const aheadKey = ahead.map(keyOf).join(' ');
  const aheadRef = useRef(ahead);
  useEffect(() => {
    aheadRef.current = ahead;
  });
  useEffect(() => {
    for (const question of aheadRef.current) {
      for (const face of [...question.person_faces, ...question.faces]) new Image().src = faceCropUrl(idOfFace(face), 224);
      if (question.count > question.faces.length) cache.load(question.group_id, `n${question.count}`);
    }
  }, [aheadKey, cache]);

  // Where the focus was is gone (the last answer, the group page): to the question
  const previousRef = useRef({ key: null, open: false });
  useEffect(() => {
    const previous = previousRef.current;
    previousRef.current = { key: currentKey, open: open !== null };
    if (open) return;
    const lost = document.activeElement === document.body || !document.activeElement?.isConnected;
    if (previous.open || (previous.key !== null && previous.key !== currentKey && lost)) {
      headingRef.current?.focus({ preventScroll: true });
    }
  }, [currentKey, open]);

  const allFaces = (question) => async () => {
    if (question.count <= question.faces.length) return { ok: true, ids: question.faces.map(idOfFace) };
    const found = await cache.load(question.group_id, `n${question.count}`);
    return found.ok ? { ok: true, ids: found.faces.map(idOfFace) } : found;
  };

  // The question of `key` is answered: it leaves and the next one shows; a refusal brings it back, and so does Undo
  const answer = (key, request, draft) => {
    const nextKey = queue.map(keyOf).find((other) => other !== key) ?? null;
    const from = open;
    run({
      ...request,
      apply: () => {
        const restore = list.remove([key]);
        setShownKey(nextKey);
        setBackKey(null);
        setSkipped((keys) => keys.filter((other) => other !== key));
        setAnswered((value) => value + 1);
        setOpen(null);
        return () => {
          restore();
          setShownKey(key);
          setAnswered((value) => Math.max(0, value - 1));
          if (from) setOpen({ ...from, draft });
        };
      },
      undone: () => {
        setBackKey(key);
        setAnswered((value) => Math.max(0, value - 1));
      },
    });
  };

  const onlyOne = items.length < 2 && list.next === null;
  const skip = () => {
    if (!current || onlyOne) return;
    const after = [...later.filter((key) => key !== currentKey), currentKey];
    const left = items.map(keyOf).filter((key) => !after.includes(key));
    // Every question was passed once: they come again, in the order they were passed
    const again = left.length === 0 && list.next === null;
    setSkipped(again ? [] : after);
    setShownKey(left[0] ?? after[0]);
    setBackKey(null);
  };

  const yes = () => {
    if (current) answer(currentKey, actions.name(allFaces(current), { person_id: current.person.id }, current.person.name));
  };
  const no = () => {
    if (current) answer(currentKey, actions.refuse(allFaces(current), current.person));
  };
  const look = () => setOpen({ id: current.group_id, count: current.count, person: current.person, key: currentKey });

  const keysRef = useRef({});
  useEffect(() => {
    keysRef.current = { y: yes, n: no, arrowright: skip };
  });
  const listening = current !== null && open === null;
  useEffect(() => {
    if (!listening) return undefined;
    const onKeyDown = (event) => {
      if (event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.isComposing || event.keyCode === 229 || hasOwnKeys(event.target)) return;
      // Not the keys of something laid over the window
      const dialog = rootRef.current?.closest('[role="dialog"]');
      if (dialog && event.target !== document.body && !dialog.contains(event.target)) return;
      const action = keysRef.current[String(event.key).toLowerCase()];
      if (!action) return;
      event.preventDefault();
      action();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [listening]);

  // The second click of a double click would answer a question nobody has read
  const once = (action) => (event) => {
    if (event.detail <= 1) action();
  };

  const end = (title, text) => (
    <div className="mx-auto flex max-w-md flex-col items-center gap-3 py-12 text-center">
      <p ref={headingRef} tabIndex={-1} className="font-bold text-neutral-900 outline-none dark:text-white">{title}</p>
      <p className={cn('text-sm', mutedText)}>{text}</p>
      <div className="flex flex-wrap justify-center gap-2">
        {groups > 0 && <button type="button" onClick={() => onGo?.('unnamed')} className={primaryButton}>{t('nav.unnamed')}</button>}
        <button type="button" onClick={() => onGo?.('people')} className={plainButton}>{t('nav.people')}</button>
      </div>
    </div>
  );

  let body;
  if (!list.loaded) {
    body = list.status === 'failed'
      ? <Failed onRetry={list.reload}>{list.code ? failureText({ code: list.code }) : t('questions.failed')}</Failed>
      : <Busy>{t('questions.loading')}</Busy>;
  } else if (!current) {
    if (list.next !== null) {
      body = list.more === 'failed'
        ? <Failed onRetry={list.loadMore}>{t('questions.failed')}</Failed>
        : <Busy>{t('questions.loading')}</Busy>;
    } else if (answered > 0) {
      body = end(t('questions.doneTitle'), t('questions.done'));
    } else {
      body = end(t('questions.emptyTitle'), t('questions.empty'));
    }
  } else {
    const { name } = current.person;
    const rest = current.count - Math.min(current.faces.length, SHOWN);
    body = (
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
        <p className={cn('text-center text-xs tabular-nums', mutedText)}>
          {t('questions.progress', { number: formatNumber(number), total: formatNumber(total) })}
        </p>
        {/* Above the faces: the answers stay in one place however many faces a question has, and no toast covers
            them on a phone */}
        <h3 ref={headingRef} tabIndex={-1} className="break-words text-center text-lg font-bold text-neutral-900 outline-none dark:text-white sm:text-xl">
          {ask}
        </h3>
        <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:justify-center">
          <button type="button" onClick={once(yes)} aria-keyshortcuts="Y" className={cn(primaryButton, 'min-h-12 sm:min-w-[8rem]')}>
            {t('questions.yes')}
            <Key>{'Y'}</Key>
          </button>
          <button type="button" onClick={once(no)} aria-keyshortcuts="N" className={cn(plainButton, 'min-h-12 sm:min-w-[8rem]')}>
            {t('questions.no')}
            <Key>{'N'}</Key>
          </button>
          <button type="button" onClick={once(skip)} disabled={onlyOne} aria-keyshortcuts="ArrowRight" className={cn(plainButton, 'min-h-12')}>
            {t('questions.skip')}
            <Key>{'→'}</Key>
          </button>
          <button type="button" onClick={look} className={cn(plainButton, 'min-h-12')}>{t('questions.look')}</button>
        </div>
        <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)] sm:gap-4">
          <section className="min-w-0 p-2">
            <h4 className={cn('mb-1.5 truncate text-xs font-semibold', mutedText)}>{name}</h4>
            <Faces label={t('questions.known', { name })} faces={current.person_faces.slice(0, 4).map(idOfFace)} columns="grid-cols-4 sm:grid-cols-2" />
          </section>
          <section className="min-w-0 rounded-2xl border border-gray-200 p-2 dark:border-neutral-700">
            <h4 className={cn('mb-1.5 text-xs font-semibold', mutedText)}>{t('questions.group')}</h4>
            <Faces label={t('questions.group')} faces={current.faces.slice(0, SHOWN).map(idOfFace)} columns="grid-cols-4" />
            {rest > 0 && (
              <button type="button" onClick={look} className={cn(plainButton, 'mt-2 w-full')}>
                {t('questions.more', { count: rest, formatted: formatNumber(rest) })}
              </button>
            )}
          </section>
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="relative flex min-h-0 flex-1 flex-col">
      <Announcer
        id={currentKey ?? ''}
        text={current && !open ? t('questions.announce', { number: formatNumber(number), total: formatNumber(total), question: ask }) : ''}
      />
      <div className="flex min-h-0 flex-1 flex-col" style={open ? { visibility: 'hidden' } : undefined}>
        <SectionHeader menu={menu} title={t('nav.questions')} count={list.loaded ? list.total : count} />
        <div aria-busy={list.status === 'loading'} className="custom-scrollbar min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-3 sm:p-4">
          {list.loaded && list.status === 'failed' && (
            <div role="alert" className="mb-4 flex flex-wrap items-center gap-3">
              <p className={errorText}>{t('questions.refreshFailed')}</p>
              <button type="button" onClick={list.reload} className={plainButton}>{t('common:retry')}</button>
            </div>
          )}
          {body}
        </div>
      </div>
      {open && (
        <GroupPage
          key={open.id}
          groupId={open.id}
          count={open.count}
          person={open.person}
          draft={open.draft}
          cache={cache}
          version={version}
          people={people}
          backLabel={t('group.backToQuestion')}
          onBack={() => setOpen(null)}
          onName={(ids, target, label, draft) => answer(open.key, actions.name(ids, target, label), draft)}
          onHide={(ids, draft) => answer(open.key, actions.hide(ids), draft)}
          onOpenPicture={onOpenPicture}
        />
      )}
    </div>
  );
}
