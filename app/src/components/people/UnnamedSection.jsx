import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { PartyPopper } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';
import { Busy, Failed } from '../characters/window/UnknownSection';
import { errorText, mutedText, plainButton } from '../characters/window/windowStyles';
import { Announcer } from './Announcer';
import { FaceMenu } from './FaceMenu';
import { FacePicture } from './FaceTile';
import { GroupPage } from './GroupPage';
import { LoadMore } from './LoadMore';
import { SectionHeader } from './SectionHeader';
import { faceCropUrl, fetchGroups } from './peopleRequests';
import { useFailureText, usePhrases } from './peopleText';
import { useGroupActions } from './useGroupActions';
import { useGroupCache, usePeoplePages } from './usePeopleData';

const idOfGroup = (group) => group.id;
// The faces of the next group whose pictures are asked for ahead
const AHEAD = 12;

// A group as a card: up to four of its faces, how many there are, and a menu with Hide.
const GroupCard = memo(function GroupCard({ group, number, faces, onOpen, onHide }) {
  const { t } = useTranslation('people');
  const shown = group.faces.slice(0, 4);
  return (
    <li className="group/face relative min-w-0">
      <button
        type="button"
        data-group-id={group.id}
        onClick={() => onOpen(group)}
        aria-label={t('unnamed.openGroup', { number, faces })}
        className="block w-full min-w-0 rounded-xl text-left outline-none focus-visible:ring-4 focus-visible:ring-indigo-500/30"
      >
        <span className={cn('grid aspect-square w-full grid-cols-2 gap-0.5 overflow-hidden rounded-xl bg-gray-100 dark:bg-neutral-800', shown.length > 2 && 'grid-rows-2')}>
          {shown.map((faceId) => (
            <span key={faceId} className="block min-h-0 overflow-hidden">
              <FacePicture faceId={faceId} side={224} />
            </span>
          ))}
        </span>
        <span className={cn('mt-1.5 block truncate px-0.5 text-xs', mutedText)}>{faces}</span>
      </button>
      <FaceMenu label={t('unnamed.menu', { number })} items={[{ id: 'hide', label: t('unnamed.hide'), onSelect: () => onHide(group) }]} />
    </li>
  );
});

/**
 * "Who is this?": the groups of faces without a name, the largest first (owner only). A group opens on top of the list,
 * which stays where it was scrolled to; after naming or hiding it, the next group shows at once.
 * PeopleWindow passes: `menu` (the narrow window's section menu, for the header), `count` and `questions` (the numbers
 * in the navigation), `people` (the rows of GET /people/list), `version` (load again when it goes up), `run`
 * (usePeopleActions), `onOpenPicture(picture, siblings)`, `onGo(section)` and `scanning` (faces are being searched).
 */
export function UnnamedSection({ menu, count, questions, people = [], version = 0, run, onOpenPicture, onGo, scanning = false }) {
  const { t } = useTranslation('people');
  const phrases = usePhrases();
  const failureText = useFailureText();
  const actions = useGroupActions();
  const groups = usePeoplePages(fetchGroups, 'groups', idOfGroup, version);
  const cache = useGroupCache();
  // The group that is open: { id, count, index (where it was in the list), draft }
  const [open, setOpen] = useState(null);
  // Whether something was named or hidden here, for the words at the end
  const [worked, setWorked] = useState(false);
  const rootRef = useRef(null);
  const headingRef = useRef(null);
  // The card to focus once the list shows again: a group id, or a position
  const focusRef = useRef(null);
  const { items } = groups;

  const latest = useRef({});
  useEffect(() => {
    latest.current = { groups };
  });

  const openGroup = useCallback((group) => {
    focusRef.current = group.id;
    setOpen({ id: group.id, count: group.count, index: latest.current.groups.items.indexOf(group) });
  }, []);

  useEffect(() => {
    const wanted = focusRef.current;
    if (open || wanted === null) return;
    focusRef.current = null;
    const cards = [...rootRef.current.querySelectorAll('[data-group-id]')];
    const card = typeof wanted === 'number'
      ? cards[Math.min(wanted, cards.length - 1)]
      : cards.find((entry) => entry.dataset.groupId === wanted);
    (card ?? headingRef.current)?.focus({ preventScroll: true });
  }, [open, items]);

  // The group that follows the open one, or the first that is left
  const following = () => {
    if (!open) return null;
    const found = items.findIndex((group) => group.id === open.id);
    const rest = items.filter((group) => group.id !== open.id);
    const next = rest[found >= 0 ? found : open.index] ?? rest[0];
    return next ? { id: next.id, count: next.count, index: rest.indexOf(next) } : null;
  };
  const next = following();

  // The next group is there before it is asked for
  const nextId = next?.id;
  useEffect(() => {
    if (!nextId) return;
    cache.load(nextId, `${version}:0`).then((result) => {
      if (!result.ok) return;
      for (const face of result.faces.slice(0, AHEAD)) new Image().src = faceCropUrl(face.id, 224);
    });
  }, [cache, nextId, version]);

  // The open group leaves the list and the next one shows; a refusal brings both back
  const leave = (request, draft) => {
    const from = open;
    const to = next;
    run({
      ...request,
      apply: () => {
        const restore = groups.remove([from.id]);
        focusRef.current = to ? to.id : 0;
        setOpen(to);
        setWorked(true);
        return () => {
          restore();
          setOpen((now) => (now?.id === to?.id ? { ...from, draft } : now));
        };
      },
    });
  };

  const hideGroup = useCallback((group) => {
    const faces = async () => {
      const found = await cache.load(group.id, `hide:${group.count}`);
      return found.ok ? { ok: true, ids: found.faces.map((face) => face.id) } : found;
    };
    run({
      ...actions.hide(faces),
      apply: () => {
        focusRef.current = latest.current.groups.items.indexOf(group);
        setWorked(true);
        return latest.current.groups.remove([group.id]);
      },
    });
  }, [actions, cache, run]);

  let body;
  if (!groups.loaded) {
    body = groups.status === 'failed'
      ? <Failed onRetry={groups.reload}>{groups.code ? failureText({ code: groups.code }) : t('unnamed.failed')}</Failed>
      : <Busy>{t('unnamed.loading')}</Busy>;
  } else if (items.length === 0 && groups.next === null) {
    const done = worked && !scanning;
    let text = worked ? t('unnamed.done') : t('unnamed.empty');
    if (scanning) text = t('unnamed.searching');
    body = (
      <div className="mx-auto flex max-w-md flex-col items-center gap-3 py-12 text-center">
        {done && <PartyPopper className="h-8 w-8 text-indigo-500 dark:text-indigo-400" aria-hidden="true" />}
        <p className="font-bold text-neutral-900 dark:text-white">{done ? t('unnamed.doneTitle') : t('unnamed.emptyTitle')}</p>
        <p className={cn('text-sm', mutedText)}>{text}</p>
        <div className="flex flex-wrap justify-center gap-2">
          {questions > 0 && <button type="button" onClick={() => onGo?.('questions')} className={plainButton}>{t('nav.questions')}</button>}
          <button type="button" onClick={() => onGo?.('people')} className={plainButton}>{t('nav.people')}</button>
        </div>
      </div>
    );
  } else {
    body = (
      <>
        <p className={cn('mb-4 max-w-2xl text-sm', mutedText)}>{t('unnamed.intro')}</p>
        <ul aria-label={t('unnamed.groups')} className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-x-3 gap-y-4 sm:grid-cols-[repeat(auto-fill,minmax(152px,1fr))]">
          {items.map((group, index) => (
            <GroupCard key={group.id} group={group} number={index + 1} faces={phrases.faces(group.count)} onOpen={openGroup} onHide={hideGroup} />
          ))}
        </ul>
        <LoadMore pages={groups} busyText={t('unnamed.loading')} failedText={t('unnamed.failed')} />
      </>
    );
  }

  return (
    <div ref={rootRef} className="relative flex min-h-0 flex-1 flex-col">
      <Announcer id={open?.id ?? ''} text={open ? t('group.announce', { faces: phrases.faces(open.count) }) : ''} />
      {/* Stays in the page under the open group, so that it keeps its place */}
      <div className="flex min-h-0 flex-1 flex-col" style={open ? { visibility: 'hidden' } : undefined}>
        <SectionHeader menu={menu} title={t('nav.unnamed')} count={groups.loaded ? groups.total : count} headingRef={headingRef} />
        <div aria-busy={groups.status === 'loading'} className="custom-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
          {groups.loaded && groups.status === 'failed' && (
            <div role="alert" className="mb-4 flex flex-wrap items-center gap-3">
              <p className={errorText}>{t('unnamed.refreshFailed')}</p>
              <button type="button" onClick={groups.reload} className={plainButton}>{t('common:retry')}</button>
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
          draft={open.draft}
          cache={cache}
          version={version}
          people={people}
          backLabel={t('group.back')}
          onBack={() => setOpen(null)}
          onName={(ids, target, label, draft) => leave(actions.name(ids, target, label), draft)}
          onHide={(ids, draft) => leave(actions.hide(ids), draft)}
          onOpenPicture={onOpenPicture}
        />
      )}
    </div>
  );
}
