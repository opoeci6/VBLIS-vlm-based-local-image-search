import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { UsersRound, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useBackToClose } from '../../../hooks/useBackToClose';
import { useBackdropDismiss } from '../../../hooks/useBackdropDismiss';
import { useCharacterList } from '../../../hooks/useCharacterList';
import { useEscapeKey } from '../../../hooks/useEscapeKey';
import { useRenderSteps } from '../../../hooks/useRenderSteps';
import { useUnknownGroups } from '../../../hooks/useUnknownGroups';
import { useReplica } from '../../../session/replicaContext';
import { useSession } from '../../../session/sessionContext';
import {
  DEFAULT_SORT, DEFAULT_VIEW, SECTION_ALL, SECTION_MORE, SECTION_OWN, SECTION_UNKNOWN, SORTS, VIEWS,
  buildSearchIndex, buildSections, buildSeriesSuggestions, filterCharacters, fold, indexSeries, limitSections,
  listSeries, nameOf, seriesLabel, seriesSection, sortCharacters,
} from '../../../utils/characterList';
import { MAX_CHARACTERS } from '../../../utils/characterNames';
import { cn } from '../../../utils/cn';
import { readJson, writeJson } from '../../../utils/storage';
import { CharacterSections } from './CharacterCards';
import { CharacterDetails } from './CharacterDetails';
import { CharacterPicturesPage } from './CharacterPicturesPage';
import { SectionMenu, SectionTabs } from './SectionNav';
import { SelectionFooter } from './SelectionFooter';
import { HiddenPage } from './HiddenPage';
import { MarkedPage } from './MarkedPage';
import { MoreSection } from './MoreSection';
import { UnknownGroupPage } from './UnknownGroupPage';
import { Busy, Failed, UnknownSection } from './UnknownSection';
import { WindowToolbar } from './WindowToolbar';
import { useMorePictures } from './useMorePictures';
import { errorText, mutedText, plainButton } from './windowStyles';

// The grid or list and the sort are remembered between visits.
const STORAGE_KEY = 'characters_window';

const readPrefs = () => {
  const saved = readJson(STORAGE_KEY, null);
  return {
    view: VIEWS.includes(saved?.view) ? saved.view : DEFAULT_VIEW,
    sort: SORTS.includes(saved?.sort) ? saved.sort : DEFAULT_SORT,
  };
};

/**
 * The Characters window: every character VBLIS knows in the user's pictures, to choose for the search (up to the
 * limit), look at, name or rename, and, for the owner, the pictures of characters VBLIS can't name (Unrecognized) and
 * the named pictures that may show more characters.
 * Nothing of it exists while it is closed: no requests, no key handlers.
 *  - `startSection`: 'all', 'own', 'unknown' or 'more'
 *  - `selected`: the chosen characters (entries of useSearchFilters); `onToggle(character)`, `onClear()`
 *  - `onShow()`: run the search and close; `onLoaded(characters)`: after every load of the list
 *  - `onOpenPicture(pictures, index, options)`: show a picture of a character full size over the window, stepping
 *    through `pictures`. `options`: `canSetCover`, `isCover(picture)`, `onSetCover(picture)` (answers true when the
 *    cover was set; a refusal is a toast already), `onClosed(lastPicture)` when the view is closed, and
 *    `onCharactersChanged(path, characters, maybe)` when the user corrected the characters of a picture in it
 *    (`maybe`: the suggestions of the picture afterwards, or undefined).
 */
export function CharactersWindow({ isOpen, ...props }) {
  return isOpen ? <WindowContent {...props} /> : null;
}

function WindowContent({ startSection = SECTION_ALL, onClose, selected, onToggle, onClear, onShow, onLoaded, onOpenPicture, setToast }) {
  const { t, i18n } = useTranslation('characters');
  const language = i18n.language;
  const { isOwner, mode } = useSession();
  const { readOnly } = useReplica();
  const canEdit = isOwner && !readOnly;

  const [section, setSection] = useState(
    (startSection === SECTION_UNKNOWN || startSection === SECTION_MORE) && !canEdit ? SECTION_ALL : startSection
  );
  const [find, setFind] = useState('');
  const [prefs, setPrefs] = useState(readPrefs);
  const [detailsId, setDetailsId] = useState(null);
  const [groupId, setGroupId] = useState(null);
  // The character whose page of all pictures is shown (in place of the list), and the picture last looked at on
  // that page, which the belt of the same character starts on when the panel comes back.
  const [picturesId, setPicturesId] = useState(null);
  const [viewed, setViewed] = useState(null);
  // Counts the corrections made in the full-size view, for the page of all pictures to load again
  const [picturesVersion, setPicturesVersion] = useState(0);
  // The page of the pictures the user hid (in Unrecognized)
  const [hiddenOpen, setHiddenOpen] = useState(false);
  // The page of the pictures marked in "May show more characters" (no one else, not this character)
  const [markedOpen, setMarkedOpen] = useState(false);
  const scrollRef = useRef(null);

  useEscapeKey(true, onClose);
  useBackToClose(true, onClose);
  const backdropDismiss = useBackdropDismiss(onClose);
  useEffect(() => {
    writeJson(STORAGE_KEY, prefs);
  }, [prefs]);

  // ---- the list
  const list = useCharacterList({ enabled: true, onLoaded });
  const model = useMemo(() => {
    const seriesById = indexSeries(list.characters, list.series);
    return { seriesById, keys: buildSearchIndex(list.characters, seriesById) };
  }, [list.characters, list.series]);
  const navSeries = useMemo(
    () => listSeries(list.characters, model.seriesById, { sort: prefs.sort, language }),
    [list.characters, model.seriesById, prefs.sort, language]
  );
  const seriesSuggestions = useMemo(
    () => buildSeriesSuggestions(list.series, list.allSeries, language),
    [list.series, list.allSeries, language]
  );

  // A section that went away (its series renamed, its last character moved) falls back to All.
  const known = section === SECTION_ALL || section === SECTION_OWN
    || ((section === SECTION_UNKNOWN || section === SECTION_MORE) && canEdit)
    || navSeries.some((entry) => seriesSection(entry.id) === section);
  const activeSection = known ? section : SECTION_ALL;
  const needle = fold(find);
  const searching = needle !== '';
  const showingGroups = activeSection === SECTION_UNKNOWN && !searching;
  const showingMore = activeSection === SECTION_MORE && !searching;

  const unknown = useUnknownGroups(canEdit && activeSection === SECTION_UNKNOWN);
  const more = useMorePictures(canEdit && activeSection === SECTION_MORE, picturesVersion);
  const openGroup = showingGroups && groupId ? unknown.groups.find((group) => group.id === groupId) : null;
  const showingHidden = showingGroups && hiddenOpen;
  const showingMarked = showingMore && markedOpen;

  const shown = useMemo(() => sortCharacters(
    filterCharacters(list.characters, { section: activeSection, needle, keys: model.keys }),
    prefs.sort,
    language
  ), [list.characters, activeSection, needle, model.keys, prefs.sort, language]);
  const sections = useMemo(
    () => buildSections(shown, { section: activeSection, searching, seriesById: model.seriesById, language }),
    [shown, activeSection, searching, model.seriesById, language]
  );
  const { limit, hasMore, sentinelRef } = useRenderSteps(shown.length, `${activeSection}|${needle}|${prefs.sort}|${prefs.view}`);
  const visibleSections = useMemo(() => limitSections(sections, limit), [sections, limit]);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [activeSection, needle, prefs.sort, groupId]);

  // ---- choosing: the callbacks keep their identity, so the cards do not draw again at every click
  const selectedIds = useMemo(() => new Set(selected.map((entry) => entry.id)), [selected]);
  const full = selected.length >= MAX_CHARACTERS;
  const toggleRef = useRef(onToggle);
  useEffect(() => {
    toggleRef.current = onToggle;
  });
  const handleToggle = useCallback((character) => toggleRef.current?.(character), []);
  const handleDetails = useCallback((id) => {
    setViewed(null);
    setDetailsId(id);
  }, []);
  const charactersById = useMemo(() => new Map(list.characters.map((character) => [character.id, character])), [list.characters]);
  const detailed = detailsId ? charactersById.get(detailsId) : null;
  const allPictures = picturesId ? charactersById.get(picturesId) : null;

  // ---- leaving and entering sections
  const goTo = (id) => {
    setSection(id);
    setFind('');
    setDetailsId(null);
    setPicturesId(null);
    setGroupId(null);
    setHiddenOpen(false);
    setMarkedOpen(false);
  };
  const search = (text) => {
    setFind(text);
    setDetailsId(null);
  };
  const closeDetails = useCallback(() => setDetailsId(null), []);
  const closeGroup = useCallback(() => setGroupId(null), []);

  const reloadList = list.reload;
  // "All pictures" replaces the panel and the list; its arrow goes back to the panel of the same character.
  const showAllPictures = useCallback(() => {
    setViewed(null);
    setPicturesId(detailsId);
    setDetailsId(null);
  }, [detailsId]);
  const closePictures = useCallback(() => {
    setDetailsId(picturesId);
    setPicturesId(null);
  }, [picturesId]);
  // Fixing the characters of a picture in the full-size view changes the counts and what the pictures show: the list
  // loads again, and the page of all pictures (if it is the one underneath) loads what it shows again.
  const charactersChanged = useCallback(() => {
    reloadList();
    setPicturesVersion((version) => version + 1);
  }, [reloadList]);
  const openPicture = useCallback((pictures, index, options) => {
    onOpenPicture?.(pictures, index, {
      ...options,
      onSetCover: async (picture) => {
        const result = await options.onSetCover(picture);
        if (!result.ok) setToast?.({ message: result.text, type: 'error' });
        return result.ok;
      },
      // The page that opens it may take the change in itself (the More page changes its card, the list is not loaded again)
      onCharactersChanged: options.onCharactersChanged ?? charactersChanged,
    });
  }, [onOpenPicture, charactersChanged, setToast]);
  // A correction made in the full-size view opened from "May show more characters": the card changes in place, with
  // the suggestions the view answered (or the old ones less the characters the picture has now), and only the counts of
  // the list load again: the page does not load again, so the card does not disappear.
  const morePatch = more.patch;
  const moreReload = more.reload;
  const moreChanged = useCallback((path, characters, maybe) => {
    reloadList();
    if (!Array.isArray(characters)) {
      moreReload();
      return;
    }
    morePatch(path, (current) => ({
      characters,
      maybe: Array.isArray(maybe)
        ? maybe
        : (Array.isArray(current.maybe) ? current.maybe : []).filter((entry) => !characters.some((character) => character.id === entry.id)),
    }));
  }, [reloadList, morePatch, moreReload]);
  const openMorePicture = useCallback((pictures, index, options) => {
    openPicture(pictures, index, { ...options, onCharactersChanged: moreChanged });
  }, [openPicture, moreChanged]);
  const pictureViewed = useCallback((picture) => setViewed({ id: picturesId, picture }), [picturesId]);
  const reloadUnknown = unknown.reload;
  const groupDone = useCallback(() => {
    setGroupId(null);
    reloadList();
    reloadUnknown();
  }, [reloadList, reloadUnknown]);
  const groupGone = useCallback(() => {
    setGroupId(null);
    reloadUnknown();
    setToast?.({ message: t('unknown.groupGone'), type: 'info' });
  }, [reloadUnknown, setToast, t]);

  const openHidden = useCallback(() => setHiddenOpen(true), []);
  const closeHidden = useCallback(() => setHiddenOpen(false), []);
  const openMarked = useCallback(() => setMarkedOpen(true), []);
  // Pictures that were marked "no one else" may be back: the More page loads again
  const closeMarked = useCallback(() => {
    setMarkedOpen(false);
    moreReload();
  }, [moreReload]);

  // ---- what the right part shows
  const ownCount = list.characters.reduce((total, character) => total + (character.own ? 1 : 0), 0);
  const counts = {
    all: list.characters.length,
    own: ownCount,
    unknown: unknown.loaded ? unknown.groups.length : null,
    more: more.loaded ? more.count : null,
  };
  const navSection = searching ? null : activeSection;

  let body;
  if (showingGroups) {
    body = <UnknownSection unknown={unknown} onOpen={setGroupId} onShowHidden={openHidden} />;
  } else if (showingMore) {
    body = <MoreSection more={more} onOpenPicture={openMorePicture} onChanged={reloadList} onShowMarked={openMarked} setToast={setToast} />;
  } else if (!list.loaded) {
    body = list.status === 'failed'
      ? <Failed onRetry={list.reload}>{t('list.failed')}</Failed>
      : <Busy>{t('list.loading')}</Busy>;
  } else if (!list.available) {
    body = <p className={cn('py-12 text-center text-sm', mutedText)}>{t('list.unavailable')}</p>;
  } else {
    body = (
      <>
        {list.status === 'failed' && (
          <div role="alert" className="mb-4 flex flex-wrap items-center gap-3">
            <p className={errorText}>{t('list.refreshFailed')}</p>
            <button type="button" onClick={list.reload} className={plainButton}>{t('common:retry')}</button>
          </div>
        )}
        {shown.length === 0 ? (
          <p className={cn('py-12 text-center text-sm', mutedText)}>
            {searching ? t('empty.search', { text: find.trim() }) : activeSection === SECTION_OWN ? t('empty.own') : t('empty.all')}
          </p>
        ) : (
          <CharacterSections
            sections={visibleSections}
            view={prefs.view}
            selectedIds={selectedIds}
            full={full}
            onToggle={handleToggle}
            onDetails={handleDetails}
            showSeries={activeSection === SECTION_ALL || searching}
            seriesById={model.seriesById}
          />
        )}
        {hasMore && <div ref={sentinelRef} aria-hidden="true" className="h-px" />}
        {canEdit && !searching && activeSection === SECTION_OWN && (
          <p className={cn('mt-7 text-xs', mutedText)}>{t('empty.ownHint')}</p>
        )}
      </>
    );
  }

  return (
    <div
      className={cn(
        'app-overlay fixed inset-0 z-[65] flex items-stretch justify-center bg-black/40 dark:bg-black/60 backdrop-blur-sm sm:items-center sm:p-4',
        // The Windows app's title bar (32 px, always on top) would cover the top of a narrow window: start below it.
        mode !== 'network' && 'top-8'
      )}
      {...backdropDismiss}
    >
      <div
        role="dialog"
        aria-label={t('window.title')}
        className="relative flex h-dvh max-h-full w-full max-w-full flex-col overflow-hidden border-gray-200 bg-white pt-safe pb-safe px-safe shadow-2xl animate-in fade-in zoom-in-95 duration-200 dark:border-neutral-800 dark:bg-neutral-900 sm:h-[min(50rem,92dvh)] sm:rounded-2xl sm:border sm:p-0 md:w-[min(1160px,calc(100vw-2rem))] md:flex-row"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common:close')}
          title={t('common:close')}
          className="absolute right-[max(0.5rem,env(safe-area-inset-right))] top-[max(0.5rem,env(safe-area-inset-top))] z-30 flex h-10 w-10 items-center justify-center rounded-xl text-neutral-500 hover:bg-gray-100 hover:text-neutral-900 dark:hover:bg-neutral-800 dark:hover:text-white sm:right-2 sm:top-2"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>

        <nav className="hidden min-h-0 w-60 flex-shrink-0 flex-col border-r border-gray-200 p-4 pr-2 dark:border-neutral-800 md:flex">
          <h2 className="mb-4 flex items-center gap-2 text-xl font-bold text-neutral-900 dark:text-white">
            <UsersRound className="h-5 w-5 text-indigo-500 dark:text-indigo-400" aria-hidden="true" />
            {t('window.title')}
          </h2>
          <SectionTabs section={navSection} canEdit={canEdit} counts={counts} series={navSeries} onSelect={goTo} />
        </nav>

        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {showingHidden ? (
            <HiddenPage onBack={closeHidden} onChanged={reloadUnknown} setToast={setToast} />
          ) : showingMarked ? (
            <MarkedPage onBack={closeMarked} onChanged={reloadList} onOpenPicture={openPicture} setToast={setToast} />
          ) : openGroup ? (
            <UnknownGroupPage
              key={openGroup.id}
              group={openGroup}
              seriesSuggestions={seriesSuggestions}
              onBack={closeGroup}
              onGone={groupGone}
              onDone={groupDone}
              onRestored={reloadUnknown}
              setToast={setToast}
            />
          ) : allPictures ? (
            <CharacterPicturesPage
              key={allPictures.id}
              character={allPictures}
              name={nameOf(allPictures, language)}
              seriesText={seriesLabel(allPictures, model.seriesById, language)}
              canEdit={canEdit}
              onBack={closePictures}
              onChanged={reloadList}
              refresh={picturesVersion}
              onOpenPicture={openPicture}
              onViewed={pictureViewed}
            />
          ) : (
            <>
              <WindowToolbar
                menu={(
                  <SectionMenu
                    className="w-full md:hidden"
                    section={navSection}
                    canEdit={canEdit}
                    counts={counts}
                    series={navSeries}
                    onSelect={goTo}
                  />
                )}
                find={find}
                onFind={search}
                showControls={!showingGroups && !showingMore}
                sort={prefs.sort}
                onSort={(sort) => setPrefs((previous) => ({ ...previous, sort }))}
                view={prefs.view}
                onView={(view) => setPrefs((previous) => ({ ...previous, view }))}
              />
              <div ref={scrollRef} aria-busy={list.status === 'loading' && list.loaded} className="custom-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
                {body}
              </div>
            </>
          )}

          {selected.length > 0 && !openGroup && !showingHidden && !showingMarked && (
            <SelectionFooter
              selected={selected}
              onRemove={(entry) => handleToggle(charactersById.get(entry.id) ?? entry)}
              onClear={onClear}
              onShow={onShow}
            />
          )}

          {detailed && (
            <CharacterDetails
              key={detailed.id}
              character={detailed}
              seriesById={model.seriesById}
              seriesSuggestions={seriesSuggestions}
              selected={selectedIds.has(detailed.id)}
              full={full}
              canEdit={canEdit}
              onToggle={handleToggle}
              onClose={closeDetails}
              onChanged={reloadList}
              refresh={picturesVersion}
              onOpenPicture={openPicture}
              onShowAll={showAllPictures}
              startPicture={viewed?.id === detailed.id ? viewed.picture : null}
            />
          )}
        </div>
      </div>
    </div>
  );
}
