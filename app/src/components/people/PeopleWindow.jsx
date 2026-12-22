import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { UsersRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useBackToClose } from '../../hooks/useBackToClose';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useLatestJson } from '../../hooks/useLatestJson';
import { useReplica } from '../../session/replicaContext';
import { useSession } from '../../session/sessionContext';
import { readJson, writeJson } from '../../utils/storage';
import { WindowShell } from '../common/WindowShell';
import { HiddenSection } from './HiddenSection';
import { PeopleListSection } from './PeopleListSection';
import { PeopleMenu, PeopleTabs } from './PeopleNav';
import { PersonPage } from './PersonPage';
import { QuestionsSection } from './QuestionsSection';
import { UnnamedSection } from './UnnamedSection';
import { DEFAULT_SORT, MAX_PEOPLE, SORTS, filterPeople, sortPeople } from './peopleList';
import { usePeopleActions } from './usePeopleActions';
import { usePeopleList } from './usePeopleData';

// The sections, in the order of the navigation
const READY_SECTIONS = ['people', 'unnamed', 'questions', 'hidden'];
// Only the owner of a library that can be changed has these
const OWNER_SECTIONS = ['unnamed', 'questions', 'hidden'];
const STORAGE_KEY = 'people_window';
// While faces are searched and nobody is listed yet, look again this often
const SCAN_POLL_MS = 5000;
const NONE = Object.freeze([]);

const sectionsFor = (canEdit) => READY_SECTIONS.filter((id) => canEdit || !OWNER_SECTIONS.includes(id));

/**
 * The People window: the people the user named, to look at, correct and choose for the search, and, for the owner,
 * what VBLIS still asks about. A viewer (and a read-only copy) has only the People section, without editing.
 * Nothing of it exists while it is closed: no requests, no key handlers.
 *  - `startSection`: 'people', 'unnamed', 'questions' or 'hidden'; `startPersonId`: opens the page of that person
 *  - `onClose()`
 *  - `onShowPeople(persons)`: close the window and show the photos of these people (rows of GET /people/list) with
 *    the People filter
 *  - `onOpenPicture(picture, siblings)`: show a photo full size over the window, stepping through `siblings` (search
 *    results, `picture` is one of them)
 *  - `onChanged()`: names or who is in which photo changed, so the page behind should load again
 *  - `changeCount`: goes up when something else (the full-size view over the window) changed them, so that the window
 *    loads again
 */
export function PeopleWindow({ isOpen = false, ...props }) {
  return isOpen ? <WindowContent {...props} /> : null;
}

function WindowContent({
  startSection = 'people', startPersonId = null, onClose, onShowPeople, onOpenPicture, setToast, onChanged, changeCount = 0,
}) {
  const { t, i18n } = useTranslation('people');
  const { isOwner } = useSession();
  const { readOnly } = useReplica();
  const canEdit = isOwner && !readOnly;
  const sections = sectionsFor(canEdit);

  const [chosenSection, setSection] = useState(startSection);
  const section = sections.includes(chosenSection) ? chosenSection : 'people';
  const [personId, setPersonId] = useState(startPersonId);
  // Goes up with every choice in the navigation, so that a section starts at its top page
  const [visit, setVisit] = useState(0);
  const [find, setFind] = useState('');
  const [sort, setSort] = useState(() => {
    const saved = readJson(STORAGE_KEY, null)?.sort;
    return SORTS.includes(saved) ? saved : DEFAULT_SORT;
  });
  const [chosenIds, setChosenIds] = useState(NONE);

  const closePerson = useCallback(() => setPersonId(null), []);
  // In this order: with a person's page open (also from the start), Esc and Back leave the page first
  useEscapeKey(true, onClose);
  useBackToClose(true, onClose);
  useEscapeKey(personId !== null, closePerson);
  useBackToClose(personId !== null, closePerson);

  useEffect(() => {
    writeJson(STORAGE_KEY, { sort });
  }, [sort]);

  const { run, version, refresh } = usePeopleActions({ setToast, onChanged });
  const seenChangeRef = useRef(changeCount);
  useEffect(() => {
    if (changeCount > seenChangeRef.current) refresh();
    seenChangeRef.current = changeCount;
  }, [changeCount, refresh]);
  const list = usePeopleList(version);
  const { data: status, reload: reloadStatus } = useLatestJson('/people/status', canEdit);
  useEffect(() => {
    if (version > 0) reloadStatus();
  }, [version, reloadStatus]);

  const people = list.data?.people ?? NONE;
  // Faces are still being searched and this section has nothing to show yet. One that has something stays as it is: its
  // cards must not change places under the pointer
  const scanning = status?.scan?.state === 'queued' || status?.scan?.state === 'running';
  const empty = { people: people.length === 0, unnamed: !list.data?.groups }[section] ?? false;
  const waiting = scanning && list.data !== null && personId === null && empty;
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setTimeout(refresh, SCAN_POLL_MS);
    return () => clearTimeout(timer);
  }, [waiting, status, refresh]);

  const shown = useMemo(() => sortPeople(filterPeople(people, find), sort, i18n.language), [people, find, sort, i18n.language]);
  const chosen = useMemo(() => {
    const byId = new Map(people.map((person) => [person.id, person]));
    return chosenIds.map((id) => byId.get(id)).filter(Boolean);
  }, [people, chosenIds]);
  const toggle = useCallback((id) => setChosenIds((previous) => {
    if (previous.includes(id)) return previous.filter((other) => other !== id);
    return previous.length < MAX_PEOPLE ? [...previous, id] : previous;
  }), []);

  const counts = {
    people: list.data ? people.length : null,
    unnamed: list.data?.groups,
    questions: list.data?.questions,
    hidden: status?.hidden,
  };
  const goTo = (id) => {
    setSection(id);
    setPersonId(null);
    setVisit((value) => value + 1);
  };
  const menu = sections.length > 1
    ? <PeopleMenu className="w-full md:hidden" sections={sections} section={section} counts={counts} onSelect={goTo} />
    : null;
  const sectionProps = { menu, people, version, run, refresh, onOpenPicture, onGo: goTo };

  let body;
  if (personId !== null) {
    body = (
      <PersonPage
        key={personId}
        personId={personId}
        list={list}
        canEdit={canEdit}
        run={run}
        version={version}
        onBack={closePerson}
        onOpenPerson={setPersonId}
        onShowPeople={onShowPeople}
        onOpenPicture={onOpenPicture}
      />
    );
  } else if (section === 'unnamed') {
    body = <UnnamedSection key={visit} {...sectionProps} count={counts.unnamed} questions={counts.questions} scanning={scanning} />;
  } else if (section === 'questions') {
    body = <QuestionsSection key={visit} {...sectionProps} count={counts.questions} groups={counts.unnamed} />;
  } else if (section === 'hidden') {
    body = <HiddenSection key={visit} {...sectionProps} count={counts.hidden} />;
  } else {
    body = (
      <PeopleListSection
        menu={menu}
        list={list}
        shown={shown}
        find={find}
        onFind={setFind}
        sort={sort}
        onSort={setSort}
        chosen={chosen}
        onToggle={toggle}
        onClear={() => setChosenIds(NONE)}
        onShow={(persons) => onShowPeople?.(persons)}
        onOpen={setPersonId}
        canEdit={canEdit}
        status={canEdit ? status : null}
        onName={sections.includes('unnamed') ? () => goTo('unnamed') : undefined}
      />
    );
  }

  return (
    <WindowShell
      title={t('window.title')}
      icon={UsersRound}
      onClose={onClose}
      nav={<PeopleTabs sections={sections} section={section} counts={counts} onSelect={goTo} />}
    >
      {body}
    </WindowShell>
  );
}
