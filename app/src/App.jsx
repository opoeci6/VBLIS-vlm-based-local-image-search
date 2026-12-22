import { useState, useRef, useCallback, useMemo, useEffect } from 'react';
import TitleBar from './TitleBar';
import { API_BASE } from './config';
import { cn } from './utils/cn';
import { useTaskQueue } from './hooks/useTaskQueue';
import { useThemePreferences } from './hooks/useThemePreferences';
import { useToast } from './hooks/useToast';
import { hasUpdateAvailable, useAppUpdates } from './hooks/useAppUpdates';
import { useUpdateToasts } from './hooks/useUpdateToasts';
import { UpdatesContext } from './hooks/updatesContext';
import { useBackendStatus } from './hooks/useBackendStatus';
import { useModelManager } from './hooks/useModelManager';
import { useMediaSearch } from './hooks/useMediaSearch';
import { useSearchFilters } from './hooks/useSearchFilters';
import { useFileDrop } from './hooks/useFileDrop';
import { useIndexedFolders } from './hooks/useIndexedFolders';
import { useFolderContents } from './hooks/useFolderContents';
import { useCacheStats } from './hooks/useCacheStats';
import { useWindowViewer } from './hooks/useWindowViewer';
import { QueueDrawer } from './components/queue/QueueDrawer';
import { ModelSwitchWarningModal } from './components/modals/ModelSwitchWarningModal';
import { DragOverlay } from './components/common/DragOverlay';
import { Toast } from './components/common/Toast';
import { BackToTop } from './components/common/BackToTop';
import { UpdatePrompt } from './components/updates/UpdatePrompt';
import { UpdateNotesDialog } from './components/updates/UpdateNotesDialog';
import { AppHeader } from './components/layout/AppHeader';
import { IndexingStatusBar } from './components/status/IndexingStatusBar';
import { IndexingErrorsAlert } from './components/status/IndexingErrorsAlert';
import { ModelLoadErrorBanner } from './components/status/ModelLoadErrorBanner';
import { ModelDownloadBanner } from './components/status/ModelDownloadBanner';
import { ImageSearchChip } from './components/search/ImageSearchChip';
import { ActiveFilterChips } from './components/search/filters/ActiveFilterChips';
import { SearchFiltersPanel } from './components/search/filters/SearchFiltersPanel';
import { NoMatches, BackendLoading, ModelSetupState, ReadyToSearch } from './components/home/EmptyStates';
import { IndexedFoldersPanel } from './components/folders/IndexedFoldersPanel';
import { VideoGroupModal } from './components/search/VideoGroupModal';
import { MediaLightbox } from './components/media/MediaLightbox';
import { SearchResultsGrid } from './components/search/SearchResultsGrid';
import { TerminalResultsModal } from './components/search/TerminalResultsModal';
import { FolderContentsModal } from './components/folders/FolderContentsModal';
import { SettingsModal } from './components/settings/SettingsModal';
import { CharactersWindow } from './components/characters/window/CharactersWindow';
import { PeopleWindow } from './components/people/PeopleWindow';
import { fetchPeople } from './components/people/peopleRequests';
import { FolderPickerModal } from './components/folders/FolderPickerModal';
import { HttpWarningBanner } from './components/status/HttpWarningBanner';
import { apiFetch } from './utils/api';
import { useSession } from './session/sessionContext';
import { ReplicaContext, useReplicaInfo } from './session/replicaContext';
import { CharactersReadyContext } from './session/charactersContext';
import { PeopleReadyContext } from './session/peopleContext';
import { toCharacterEntry } from './utils/characterNames';
import { charactersKey } from './utils/searchFilters';
import { isReadOnlyRefusal, readOnlyMessage, readRefusalBody } from './utils/replica';

function App() {
  const { mode, isOwner, may } = useSession();
  const [isClearing, setIsClearing] = useState(false);
  const [selectedImage, setSelectedImage] = useState(null);
  // Only the path is kept; the open group is derived from the live videoGroups below so it
  // picks up frames added by "Find more frames" and closes if its group disappears.
  const [selectedVideoPath, setSelectedVideoPath] = useState(null);
  const [isFoldersExpanded, setIsFoldersExpanded] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showConfirmClear, setShowConfirmClear] = useState(false);
  // The picker for folders on the server, which is how the owner adds folders from a browser.
  const [showFolderPicker, setShowFolderPicker] = useState(false);
  // The names of folders dropped onto the page when that opened the picker (a browser can't say where they are)
  const [droppedFolderNames, setDroppedFolderNames] = useState(null);
  const { theme, setTheme, uiTheme, setUiTheme } = useThemePreferences();
  const { toast, setToast } = useToast();
  // New versions of VBLIS: the one-time question, the dot on the gear, the toasts and Settings -> About and updates
  const appUpdates = useAppUpdates();
  // The release notes window ("What's new in VBLIS x.y.z"); the toast, Settings and the window itself open it.
  const [showUpdateNotes, setShowUpdateNotes] = useState(false);
  const openUpdateNotes = useCallback(() => setShowUpdateNotes(true), []);
  const closeUpdateNotes = useCallback(() => setShowUpdateNotes(false), []);
  const updates = useMemo(() => ({ ...appUpdates, showNotes: openUpdateNotes }), [appUpdates, openUpdateNotes]);
  useUpdateToasts(updates, setToast, showUpdateNotes);
  const queue = useTaskQueue(API_BASE, setToast);
  const { status, setStatus, showErrorAlert, setShowErrorAlert, isCancellingIndexing, handleCancelIndexing } = useBackendStatus({ setToast });
  // Whether the library is a read-only copy of an index made on another computer (and what is known about it):
  // derived once here, handed to the hooks below and, through the context, to the components that hide actions.
  const replicaInfo = useReplicaInfo(status);
  const { readOnly, replica } = replicaInfo;
  // Finding anime characters is on and ready: the search box, the filters and the full-size view only show it then.
  const charactersReady = status.characters_ready === true;
  // The same for People in photos, and only for a session that may see people.
  const peopleReady = status.people_ready === true && may('people');
  // Stable so the memoized results modal does not re-render on unrelated App commits.
  const setSelectedVideoGroup = useCallback((group) => {
    setSelectedVideoPath(group ? group.path : null);
  }, []);
  const closeFolderPicker = useCallback(() => setShowFolderPicker(false), []);
  const openFolderPickerForDrop = useCallback((names) => {
    setDroppedFolderNames(names);
    setShowFolderPicker(true);
  }, []);
  // Opens Settings, on a group when one is named (an id from settingsGroups.js); a click event or nothing opens it
  // on the group used last. Every call makes a new request object, so the window tells a new request even for the
  // same group.
  const [settingsRequest, setSettingsRequest] = useState(null);
  const openSettings = useCallback((group) => {
    setSettingsRequest({ group: typeof group === 'string' ? group : null });
    setShowSettings(true);
  }, []);
  const openSharingSettings = useCallback(() => openSettings('sharing'), [openSettings]);
  const handleSearchResultsClosed = useCallback(() => {
    setSelectedImage(null);
    setSelectedVideoPath(null);
  }, []);
  // A media details scan that is running or waiting in the queue.
  const mediaInfoScanActive = queue.activeTask?.type === 'SCAN_MEDIA_INFO'
    || queue.pendingTasks.some(task => task.type === 'SCAN_MEDIA_INFO');
  const searchFilters = useSearchFilters({
    setToast,
    activeTaskId: queue.activeTask?.id ?? null,
    scanActive: mediaInfoScanActive,
    readOnly,
    charactersReady,
    peopleReady
  });
  const {
    chips: filterChips,
    clearAll: clearFilters,
    requestFilters,
    activeCount: activeFilterCount,
    characters,
    addCharacter,
    removeCharacter,
    toggleCharacter,
    clearCharacters,
    syncCharacters,
    people,
    setPeople,
    removePerson,
    clearPeople,
    syncPeople,
    detailsFilterActive,
    missingDetails,
    readDetailsNow
  } = searchFilters;
  const {
    query,
    setQuery,
    results,
    isSearching,
    hasSearched,
    showSearchResults,
    minScore,
    setMinScore,
    minSimilarity,
    setMinSimilarity,
    maxResults,
    setMaxResults,
    resetSearchTuning,
    visibleResultsCount,
    setVisibleResultsCount,
    imageSearchContext,
    imageResults,
    visibleImageResults,
    videoGroups,
    visibleVideoGroups,
    showMoreVideos,
    expandVideo,
    expandingVideoPath,
    canExpandVideos,
    setResultCharacters,
    setResultPeople,
    dropResultPeople,
    browseSort,
    setBrowseSort,
    isBrowsing,
    browseTotal,
    showBrowseHint,
    dismissBrowseHint,
    sentinelRef,
    sentinelTerminalRef,
    handleSearch,
    searchWith,
    handleImageDrop,
    findSimilar,
    handleCloseSearchResults,
    handleClearImageSearch,
    refreshSearch,
    rerunCurrentSearch,
    resetSearch
  } = useMediaSearch({
    setToast,
    onSearchStart: () => setIsFoldersExpanded(false),
    onClose: handleSearchResultsClosed,
    filters: requestFilters
  });
  // The characters of the search box. Each of these starts its search with the filters the change leads to, because the
  // state that holds them has not rendered yet (useMediaSearch.searchWith); the filters change that follows is not
  // answered by a second request.
  // After Enter took an exact name for a character: { character, text, key }, the line under the box that offers the
  // words search instead. It is shown only while the chips are those of that moment, and goes with the next search.
  const [exactNotice, setExactNotice] = useState(null);
  const latestSearch = useRef(null);
  latestSearch.current = { query, isBrowsing, isSearching, hasSearched, imageSearchContext, exactNotice, requestFilters, hasChips: (charactersReady && characters.length > 0) || people.length > 0 };
  const pickCharacter = useCallback((character) => {
    setExactNotice(null);
    const { filters, status: pickStatus } = addCharacter(character);
    if (pickStatus !== 'full') searchWith('', filters);
  }, [addCharacter, searchWith]);
  const pickExactCharacter = useCallback((character, text) => {
    const { filters, key, status: pickStatus } = addCharacter(character);
    if (pickStatus === 'full') {
      // No room for another chip: the words search, within the characters already there.
      setExactNotice(null);
      searchWith(text, filters);
      return;
    }
    searchWith('', filters);
    setExactNotice({ character: toCharacterEntry(character), text, key });
  }, [addCharacter, searchWith]);
  const searchAsWords = useCallback(() => {
    const notice = latestSearch.current.exactNotice;
    if (!notice) return;
    setExactNotice(null);
    searchWith(notice.text, removeCharacter(notice.character.id).filters);
  }, [removeCharacter, searchWith]);
  // The last chip of a library shown only for it goes back to the start page; any other removal re-runs the search.
  const removeCharacterChip = useCallback((id) => {
    const { filters, changed } = removeCharacter(id);
    const { query: typed, isBrowsing: browsing } = latestSearch.current;
    if (changed && filters === null && browsing && !typed.trim()) handleCloseSearchResults();
  }, [removeCharacter, handleCloseSearchResults]);
  const removePersonChip = useCallback((id) => {
    const { filters, changed } = removePerson(id);
    const { query: typed, isBrowsing: browsing } = latestSearch.current;
    if (changed && filters === null && browsing && !typed.trim()) handleCloseSearchResults();
  }, [removePerson, handleCloseSearchResults]);
  // The x of the search box. With words and chips (characters, people) in it, only the words go: the library of those
  // chips takes the place of a search for the words, ready for other words. Otherwise the text, the chips and the
  // results go. The other filters always stay.
  const clearSearchBox = useCallback(() => {
    const latest = latestSearch.current;
    if (latest.query.trim() && latest.hasChips) {
      const wordsSearched = latest.hasSearched && !latest.imageSearchContext && (latest.isSearching || !latest.isBrowsing);
      if (!wordsSearched) {
        setQuery('');
        return;
      }
      setExactNotice(null);
      searchWith('', latest.requestFilters);
      return;
    }
    setExactNotice(null);
    clearCharacters();
    clearPeople();
    handleCloseSearchResults();
  }, [clearCharacters, clearPeople, handleCloseSearchResults, searchWith, setQuery]);
  // The page and the results console of the Terminal theme: a search started far down in the results begins at the top.
  const pageRef = useRef(null);
  const consoleScrollRef = useRef(null);
  const scrollResultsToTop = useCallback(() => {
    for (const ref of [pageRef, consoleScrollRef]) {
      if (ref.current) ref.current.scrollTop = 0;
    }
  }, []);
  // The Characters window: null while it is closed, else where it was opened from ('filters' or 'settings'). Settings
  // stays open under it; the Filters panel makes room and comes back when the window is closed.
  const [charactersWindow, setCharactersWindow] = useState(null);
  // The People window: null while it is closed, else { from ('filters', 'settings' or 'view'), personId, key }; a new
  // key opens it afresh. Only one of the two windows is open at a time.
  const [peopleWindow, setPeopleWindow] = useState(null);
  const peopleWindowKey = useRef(0);
  const openPeopleWindow = useCallback((from, personId = null) => {
    peopleWindowKey.current += 1;
    const key = peopleWindowKey.current;
    setCharactersWindow(null);
    // Opened again from the full-size view over it, it still closes back to where it first came from
    setPeopleWindow(previous => ({ from: from === 'view' && previous ? previous.from : from, personId, key }));
  }, []);
  // The full-size view when it was opened from the Characters window (a belt, the page of all pictures)
  const windowViewer = useWindowViewer(selectedImage, setSelectedImage);
  const { active: viewerFromWindow, charactersChanged: windowCharactersChanged } = windowViewer;
  // Find similar and a character of the view show their results in the page: the window must not cover them.
  const leaveWindowForResults = useCallback(() => {
    if (viewerFromWindow) {
      setCharactersWindow(null);
      setPeopleWindow(null);
    }
  }, [viewerFromWindow]);
  // The pictures keep the corrected characters; the window hears of it too (its list counts, and the card of the
  // picture on the "May show more characters" page, which takes the suggestions that are left)
  const handleCharactersChanged = useCallback((path, list, maybe) => {
    setResultCharacters(path, list);
    windowCharactersChanged(path, list, maybe);
  }, [setResultCharacters, windowCharactersChanged]);
  // From the full-size view: the library with that character only.
  const showCharacter = useCallback((character) => {
    scrollResultsToTop();
    leaveWindowForResults();
    setSelectedImage(null);
    setSelectedVideoPath(null);
    setExactNotice(null);
    clearCharacters();
    searchWith('', addCharacter(character).filters);
  }, [clearCharacters, addCharacter, searchWith, scrollResultsToTop, leaveWindowForResults]);
  const { open: openFilters, close: closeFilters } = searchFilters;
  const openCharactersFromFilters = useCallback(() => {
    closeFilters();
    setPeopleWindow(null);
    setCharactersWindow('filters');
  }, [closeFilters]);
  const openCharactersFromSettings = useCallback(() => {
    setPeopleWindow(null);
    setCharactersWindow('settings');
  }, []);
  const closeCharactersWindow = useCallback(() => {
    if (charactersWindow === 'filters') openFilters();
    setCharactersWindow(null);
  }, [charactersWindow, openFilters]);
  // "Show pictures" in the window: the search box's words (the library without any) within the chosen characters.
  const showChosenCharacters = () => {
    setCharactersWindow(null);
    setShowSettings(false);
    setExactNotice(null);
    scrollResultsToTop();
    searchWith(query, requestFilters);
  };
  // Finding characters was turned off while the window was open
  useEffect(() => {
    if (!charactersReady) setCharactersWindow(null);
  }, [charactersReady]);

  // People in photos. The window opens from the filters, from Settings and from a face of the full-size view.
  const openPeopleFromFilters = useCallback(() => {
    closeFilters();
    openPeopleWindow('filters');
  }, [closeFilters, openPeopleWindow]);
  const openPeopleFromSettings = useCallback(() => openPeopleWindow('settings'), [openPeopleWindow]);
  const openPerson = useCallback((personId) => {
    setSelectedImage(null);
    setSelectedVideoPath(null);
    openPeopleWindow('view', personId);
  }, [openPeopleWindow]);
  const closePeopleWindow = useCallback(() => {
    if (peopleWindow?.from === 'filters') openFilters();
    setPeopleWindow(null);
  }, [peopleWindow, openFilters]);
  // "Show photos" in the window: the library of these people, within the other filters.
  const showChosenPeople = (persons) => {
    setPeopleWindow(null);
    setShowSettings(false);
    setExactNotice(null);
    scrollResultsToTop();
    searchWith('', setPeople(persons).filters);
  };
  // A name under a photo, or a face for a viewer: the library with that person only.
  const showPerson = useCallback((person) => {
    scrollResultsToTop();
    leaveWindowForResults();
    if (viewerFromWindow) setShowSettings(false);
    setSelectedImage(null);
    setSelectedVideoPath(null);
    setExactNotice(null);
    searchWith('', setPeople([person]).filters);
  }, [setPeople, searchWith, scrollResultsToTop, leaveWindowForResults, viewerFromWindow]);
  const { open: openViewer } = windowViewer;
  const openPeoplePicture = useCallback((picture, siblings) => {
    openViewer(siblings, Math.max(0, siblings.indexOf(picture)));
  }, [openViewer]);
  // People in photos was turned off while the window was open (Settings may open it before the status says so)
  useEffect(() => {
    if (peopleReady) return;
    setPeopleWindow(previous => (previous?.from === 'settings' ? previous : null));
    // No name of a picture that is on screen or in the results may come back when it is turned on again
    dropResultPeople();
    setSelectedImage(previous => (previous?.people ? { ...previous, people: undefined } : previous));
  }, [peopleReady, dropResultPeople]);

  // After a change to the people (a name, who is in a photo): the chips of the search follow or go, and the results
  // behind are searched again, once the full-size view is closed so that its list does not change under it.
  const staleResults = useRef(false);
  const viewOpen = useRef(false);
  viewOpen.current = selectedImage !== null;
  const selectedPeople = useRef(people);
  selectedPeople.current = people;
  const peopleReadsRef = useRef(0);
  const followPeopleChange = useCallback(async () => {
    if (viewOpen.current) staleResults.current = true;
    else rerunCurrentSearch();
    if (selectedPeople.current.length === 0) return;
    peopleReadsRef.current += 1;
    const read = peopleReadsRef.current;
    const result = await fetchPeople();
    if (read === peopleReadsRef.current && result.ok && Array.isArray(result.data?.people)) syncPeople(result.data.people);
  }, [rerunCurrentSearch, syncPeople]);
  useEffect(() => {
    if (selectedImage || !staleResults.current) return;
    staleResults.current = false;
    rerunCurrentSearch();
  }, [selectedImage, rerunCurrentSearch]);
  // Each side reads again after a change the other made: the window (changeCount) and the full-size view (revision).
  const [changesInView, setChangesInView] = useState(0);
  const [changesInWindow, setChangesInWindow] = useState(0);
  const handlePeopleEditedInView = useCallback(() => {
    setChangesInView(count => count + 1);
    followPeopleChange();
  }, [followPeopleChange]);
  const handlePeopleEditedInWindow = useCallback(() => {
    setChangesInWindow(count => count + 1);
    followPeopleChange();
  }, [followPeopleChange]);
  const handleSearchSubmit = (event) => {
    setExactNotice(null);
    return handleSearch(event);
  };
  const handleImageSearch = (file) => {
    setExactNotice(null);
    return handleImageDrop(file);
  };
  const characterNotice = exactNotice && hasSearched && exactNotice.key === charactersKey(characters) ? exactNotice : null;

  // The media details scan just finished: files that date, orientation and resolution filters used
  // to skip may match now, so show the new results without the user touching the filters.
  const wasScanActive = useRef(mediaInfoScanActive);
  useEffect(() => {
    const scanFinished = wasScanActive.current && !mediaInfoScanActive;
    wasScanActive.current = mediaInfoScanActive;
    if (scanFinished && detailsFilterActive) rerunCurrentSearch();
  }, [mediaInfoScanActive, detailsFilterActive, rerunCurrentSearch]);
  const selectedVideoGroup = useMemo(
    () => (selectedVideoPath ? videoGroups.find(group => group.path === selectedVideoPath) || null : null),
    [selectedVideoPath, videoGroups]
  );
  // The pictures the lightbox steps through, in display order: the frames of the open video group, else the images.
  const lightboxItems = useMemo(
    () => (selectedVideoGroup ? selectedVideoGroup.frames : imageResults),
    [selectedVideoGroup, imageResults]
  );
  const {
    modelLoadError,
    setModelLoadError,
    models,
    pendingModel,
    setPendingModel,
    backendReady,
    isSwitchingModel,
    isUnloadingModel,
    isDeletingModel,
    deleteIndexWithModel,
    setDeleteIndexWithModel,
    showConfirmDeleteModel,
    setShowConfirmDeleteModel,
    modelSwitchWarning,
    setModelSwitchWarning,
    gpuSettings,
    isSwitchingGpu,
    handleUpdatePerformanceSettings,
    handleToggleGpu,
    handleModelSwitch,
    executeModelSwitch,
    handleUnloadModel,
    handleCancelDownload,
    handleDownloadModel,
    handleDeleteModel
  } = useModelManager({
    status,
    setStatus,
    queue,
    setToast,
    replicaModelId: replica?.model_id ?? null,
    onSwitchStart: () => {
      setShowSettings(false);
      resetSearch();
    }
  });
  const { isDragging, handleDragOver, handleDragLeave, handleDrop } = useFileDrop({
    enabled: Boolean(models.active_model),
    setToast,
    onFolders: queue.enqueueFolderIndexing,
    onImage: handleImageSearch,
    readOnly,
    onBrowserFolders: openFolderPickerForDrop
  });
  const {
    indexedFolders,
    isFetchingFolders,
    selectedFolders,
    isBatchProcessing,
    fetchIndexedFolders,
    handleReindexFolder,
    handleDeleteFolderIndex,
    handleBatchDelete,
    handleBatchReindex,
    allSelectableFolderPaths,
    toggleFolderSelection,
    toggleSelectAll
  } = useIndexedFolders({
    activeModel: models.active_model,
    lastTaskId: status.last_task_id,
    isExpanded: isFoldersExpanded,
    setToast,
    onIndexChanged: refreshSearch,
    readOnly
  });
  const {
    showFolderContents,
    browsingFolder,
    folderContents,
    isFetchingFolderContents,
    isCleaningGhostRecords,
    setIsCleaningGhostRecords,
    folderVisibleLimit,
    setFolderVisibleLimit,
    handleBrowseFolderContents,
    handleCloseFolderContents
  } = useFolderContents({
    activeModel: models.active_model,
    lastTaskId: status.last_task_id,
    setToast,
    refreshFolders: fetchIndexedFolders
  });
  // From the full-size view: a picture search with the picture on screen, within the filters and characters that are set.
  const showSimilar = async (item) => {
    leaveWindowForResults();
    setSelectedImage(null);
    setSelectedVideoPath(null);
    handleCloseFolderContents();
    setExactNotice(null);
    if (await findSimilar(item)) scrollResultsToTop();
  };
  const {
    cacheStats,
    isClearingThumbnails,
    showConfirmClearThumbnails,
    setShowConfirmClearThumbnails,
    isTriggeringRebuildThumbnails,
    handleClearThumbnailCache,
    handleRebuildVideoThumbnails
  } = useCacheStats({ isSettingsOpen: showSettings, status, setToast });
  const searchInputRef = useRef(null);
  // After Back to top: the search box is ready for the next search. The page is already scrolling up, so it must not jump.
  const focusSearchInput = useCallback(() => searchInputRef.current?.focus({ preventScroll: true }), []);
  const showNoMatches = results.length === 0 && !isSearching && hasSearched && Boolean(models.active_model) && !isSwitchingModel && (query.length > 0 || Boolean(imageSearchContext) || isBrowsing);

  const handleOpenFolder = async () => {
    // Folders are indexed on the computer the copy came from.
    if (readOnly) return;
    if (!window.electronAPI) {
      if (mode === 'network' && isOwner) {
        setDroppedFolderNames(null);
        setShowFolderPicker(true);
      }
      return;
    }
    const paths = await window.electronAPI.openDirectory();
    if (paths && paths.length > 0) {
      await queue.enqueueFolderIndexing(paths);
    }
  };

  const handleClearCache = async () => {
    if (!models.active_model || readOnly) return;

    setIsClearing(true);
    try {
      const res = await apiFetch(`${API_BASE}/index/clear`, {
        method: 'POST'
      });
      // An old tab or a race: the backend refused, so nothing was cleared.
      if (res?.status === 409 && isReadOnlyRefusal(await readRefusalBody(res))) {
        setToast({ message: readOnlyMessage(), type: 'error' });
        return;
      }
      // Reset UI cleanly
      resetSearch();
      setSelectedImage(null);
      setSelectedVideoGroup(null);
    } catch (err) {
      console.error(err);
    } finally {
      setIsClearing(false);
      setShowConfirmClear(false);
      setShowSettings(false); // Optionally close modal on success
    }
  };

  const content = (
    <div
      ref={pageRef}
      className={cn(
        "isolate h-dvh w-full overflow-y-auto overflow-x-hidden font-sans flex flex-col items-center relative px-safe custom-scrollbar",
        // A browser has no title bar, so no room for one; it keeps out of a phone's notch instead.
        mode === 'network' ? "pt-safe" : "pt-8",
        uiTheme === 'terminal' ? "terminal-theme theme-terminal" : "theme-modern bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100"
      )}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* The window bar of the Windows app (and the dev page). A browser has none: the header has a menu instead. */}
      {mode !== 'network' && (
        <TitleBar
          theme={theme}
          setTheme={setTheme}
          uiTheme={uiTheme}
          setUiTheme={setUiTheme}
          sharingRunning={Boolean(status.sharing?.running)}
          sharingProblem={status.sharing?.problem ?? null}
          onOpenSharing={openSharingSettings}
        />
      )}

      {/* Drag Overlay */}
      {isDragging && <DragOverlay activeTask={queue.activeTask} pendingCount={queue.pendingCount} />}

      {/* Settings Modal */}
      <SettingsModal
        showSettings={showSettings}
        setShowSettings={setShowSettings}
        openRequest={settingsRequest}
        uiTheme={uiTheme}
        setUiTheme={setUiTheme}
        gpuSettings={gpuSettings}
        status={status}
        isSwitchingGpu={isSwitchingGpu}
        handleToggleGpu={handleToggleGpu}
        handleUpdatePerformanceSettings={handleUpdatePerformanceSettings}
        models={models}
        pendingModel={pendingModel}
        handleUnloadModel={handleUnloadModel}
        isUnloadingModel={isUnloadingModel}
        handleModelSwitch={handleModelSwitch}
        isSwitchingModel={isSwitchingModel}
        setPendingModel={setPendingModel}
        handleDownloadModel={handleDownloadModel}
        handleCancelDownload={handleCancelDownload}
        showConfirmDeleteModel={showConfirmDeleteModel}
        setShowConfirmDeleteModel={setShowConfirmDeleteModel}
        deleteIndexWithModel={deleteIndexWithModel}
        setDeleteIndexWithModel={setDeleteIndexWithModel}
        handleDeleteModel={handleDeleteModel}
        isDeletingModel={isDeletingModel}
        minScore={minScore}
        setMinScore={setMinScore}
        minSimilarity={minSimilarity}
        setMinSimilarity={setMinSimilarity}
        maxResults={maxResults}
        setMaxResults={setMaxResults}
        resetSearchTuning={resetSearchTuning}
        showConfirmClear={showConfirmClear}
        setShowConfirmClear={setShowConfirmClear}
        handleClearCache={handleClearCache}
        isClearing={isClearing}
        cacheStats={cacheStats}
        showConfirmClearThumbnails={showConfirmClearThumbnails}
        setShowConfirmClearThumbnails={setShowConfirmClearThumbnails}
        handleClearThumbnailCache={handleClearThumbnailCache}
        isClearingThumbnails={isClearingThumbnails}
        handleRebuildVideoThumbnails={handleRebuildVideoThumbnails}
        isTriggeringRebuildThumbnails={isTriggeringRebuildThumbnails}
        setToast={setToast}
        onOpenCharacters={openCharactersFromSettings}
        onOpenPeople={openPeopleFromSettings}
      />

      <CharactersWindow
        isOpen={charactersWindow !== null && charactersReady}
        onClose={closeCharactersWindow}
        selected={characters}
        onToggle={toggleCharacter}
        onClear={clearCharacters}
        onShow={showChosenCharacters}
        onLoaded={syncCharacters}
        onOpenPicture={windowViewer.open}
        setToast={setToast}
      />

      <PeopleWindow
        key={peopleWindow?.key ?? 0}
        isOpen={peopleWindow !== null && (peopleReady || (peopleWindow.from === 'settings' && isOwner))}
        startPersonId={peopleWindow?.personId ?? null}
        onClose={closePeopleWindow}
        onShowPeople={showChosenPeople}
        onOpenPicture={openPeoplePicture}
        setToast={setToast}
        onChanged={handlePeopleEditedInWindow}
        changeCount={changesInView}
      />

      {showFolderPicker && !readOnly && (
        <FolderPickerModal uiTheme={uiTheme} onClose={closeFolderPicker} onConfirm={queue.enqueueFolderIndexing} droppedNames={droppedFolderNames} />
      )}

      {/* Folder Contents Modal */}
      <FolderContentsModal showFolderContents={showFolderContents} browsingFolder={browsingFolder} folderContents={folderContents} isFetchingFolderContents={isFetchingFolderContents} isCleaningGhostRecords={isCleaningGhostRecords} setIsCleaningGhostRecords={setIsCleaningGhostRecords} folderVisibleLimit={folderVisibleLimit} setFolderVisibleLimit={setFolderVisibleLimit} handleCloseFolderContents={handleCloseFolderContents} handleReindexFolder={handleReindexFolder} setSelectedImage={setSelectedImage} setToast={setToast} uiTheme={uiTheme} />

      {/* Header */}
      <AppHeader models={models} openSettings={openSettings} queue={queue} uiTheme={uiTheme} handleSearch={handleSearchSubmit} isSearching={isSearching} searchInputRef={searchInputRef} query={query} setQuery={setQuery} activeFilterCount={activeFilterCount} filtersOpen={searchFilters.isOpen} onToggleFilters={searchFilters.toggleOpen} hasSearchResults={results.length > 0 || hasSearched} onClearSearch={clearSearchBox} onPickImage={handleImageSearch} characters={characters} onPickCharacter={pickCharacter} onExactCharacter={pickExactCharacter} onRemoveCharacter={removeCharacterChip} characterNotice={characterNotice} onSearchAsWords={searchAsWords} people={people} onRemovePerson={removePersonChip} theme={theme} setTheme={setTheme} setUiTheme={setUiTheme} updateAvailable={updates.enabled && hasUpdateAvailable(updates.state)} />

      {/* A browser on plain HTTP: its password and pictures are readable on the network */}
      <HttpWarningBanner />

      {/* Search filters panel (floats under the header) */}
      <SearchFiltersPanel filters={searchFilters} indexedFolders={indexedFolders} onChooseCharacters={openCharactersFromFilters} onChoosePeople={openPeopleFromFilters} />

      {/* Global Status Bar */}
      <IndexingStatusBar status={status} queue={queue} setToast={setToast} openSettings={openSettings} isCancellingIndexing={isCancellingIndexing} handleCancelIndexing={handleCancelIndexing} />

      {/* Indexing Errors Alert */}
      <IndexingErrorsAlert showErrorAlert={showErrorAlert} setShowErrorAlert={setShowErrorAlert} status={status} />

      <ModelLoadErrorBanner modelLoadError={modelLoadError} setModelLoadError={setModelLoadError} status={status} pendingModel={pendingModel} setPendingModel={setPendingModel} handleDownloadModel={handleDownloadModel} />

      <ModelDownloadBanner status={status} pendingModel={pendingModel} handleCancelDownload={handleCancelDownload} />

      {/* Returned video frames grouped by their source video */}
      <VideoGroupModal selectedVideoGroup={selectedVideoGroup} setSelectedVideoGroup={setSelectedVideoGroup} setSelectedImage={setSelectedImage} setToast={setToast} uiTheme={uiTheme} onFindMoreFrames={expandVideo} isFindingMoreFrames={Boolean(selectedVideoPath) && expandingVideoPath === selectedVideoPath} canFindMoreFrames={canExpandVideos} />

      {/* Lightbox Modal */}
      <MediaLightbox selectedImage={selectedImage} setSelectedImage={setSelectedImage} setToast={setToast} uiTheme={uiTheme} navItems={windowViewer.items ?? lightboxItems} onShowCharacter={showCharacter} onCharactersChanged={handleCharactersChanged} onFindSimilar={showSimilar} extraAction={windowViewer.extraAction} onShowPerson={showPerson} onOpenPerson={openPerson} onPeopleEdited={handlePeopleEditedInView} onPeopleChanged={setResultPeople} peopleRevision={changesInWindow} />

      {/* What's new in the latest VBLIS (same level as the full-size view, and after it, so it is on top) */}
      <UpdateNotesDialog open={showUpdateNotes} onClose={closeUpdateNotes} uiTheme={uiTheme} />

      {/* Global toast notification system */}
      {toast && <Toast toast={toast} onClose={() => setToast(null)} />}

      {/* Asks once whether to check for new versions (bottom-left, under every overlay) */}
      <UpdatePrompt updates={updates} />

      {/* Inline / Floating Folder Manager */}
      {models.active_model && (
        <IndexedFoldersPanel
          isFoldersExpanded={isFoldersExpanded}
          setIsFoldersExpanded={setIsFoldersExpanded}
          suppressCollapse={Boolean(showFolderContents || selectedImage || selectedVideoGroup || showSettings || queue.isDrawerOpen)}
          indexedFolders={indexedFolders}
          isFetchingFolders={isFetchingFolders}
          selectedFolders={selectedFolders}
          allSelectableFolderPaths={allSelectableFolderPaths}
          toggleSelectAll={toggleSelectAll}
          toggleFolderSelection={toggleFolderSelection}
          isBatchProcessing={isBatchProcessing}
          handleBatchReindex={handleBatchReindex}
          handleBatchDelete={handleBatchDelete}
          handleOpenFolder={handleOpenFolder}
          handleBrowseFolderContents={handleBrowseFolderContents}
          handleReindexFolder={handleReindexFolder}
          handleDeleteFolderIndex={handleDeleteFolderIndex}
          status={status}
          uiTheme={uiTheme}
        />
      )}

      {/* Main Content Area */}
      <main className="w-full max-w-7xl px-4 sm:px-6 pb-24 flex-1">
        <ImageSearchChip imageSearchContext={imageSearchContext} handleClearImageSearch={handleClearImageSearch} />

        {/* In Terminal theme the chips live in the results console while it is open */}
        {(uiTheme !== 'terminal' || !(showSearchResults && results.length > 0)) && <ActiveFilterChips chips={filterChips} onClearAll={clearFilters} className="mb-6" />}

        {showNoMatches && <NoMatches browsing={isBrowsing} filtersActive={activeFilterCount > 0} onClearFilters={clearFilters} missingDetails={detailsFilterActive ? missingDetails : 0} scanActive={mediaInfoScanActive} onReadDetails={readDetailsNow} />}

        {(!backendReady || isSwitchingModel) && !status.is_downloading && <BackendLoading isSwitchingModel={isSwitchingModel} />}

        {backendReady && !isSwitchingModel && !models.active_model && !status.is_downloading && results.length === 0 && <ModelSetupState models={models} handleModelSwitch={handleModelSwitch} openSettings={openSettings} handleDownloadModel={handleDownloadModel} pendingModel={pendingModel} />}

        {models.active_model && !isSearching && query.length === 0 && results.length === 0 && !isSwitchingModel && !showNoMatches && <ReadyToSearch uiTheme={uiTheme} indexedFolders={indexedFolders} models={models} openSettings={openSettings} handleUnloadModel={handleUnloadModel} isUnloadingModel={isUnloadingModel} status={status} />}

        {/* In-page results grid for Modern theme */}
        <SearchResultsGrid results={results} uiTheme={uiTheme} videoGroups={videoGroups} visibleVideoGroups={visibleVideoGroups} onShowMoreVideos={showMoreVideos} imageResults={imageResults} visibleImageResults={visibleImageResults} visibleResultsCount={visibleResultsCount} setVisibleResultsCount={setVisibleResultsCount} sentinelRef={sentinelRef} setSelectedVideoGroup={setSelectedVideoGroup} setSelectedImage={setSelectedImage} isBrowsing={isBrowsing} browseSort={browseSort} onBrowseSortChange={setBrowseSort} browseTotal={browseTotal} showBrowseHint={showBrowseHint} onDismissBrowseHint={dismissBrowseHint} />

        {/* Terminal Modal Console for Terminal theme */}
        <TerminalResultsModal showSearchResults={showSearchResults} results={results} uiTheme={uiTheme} handleCloseSearchResults={handleCloseSearchResults} imageSearchContext={imageSearchContext} query={query} videoGroups={videoGroups} visibleVideoGroups={visibleVideoGroups} onShowMoreVideos={showMoreVideos} imageResults={imageResults} visibleImageResults={visibleImageResults} visibleResultsCount={visibleResultsCount} setVisibleResultsCount={setVisibleResultsCount} sentinelTerminalRef={sentinelTerminalRef} scrollRef={consoleScrollRef} setSelectedVideoGroup={setSelectedVideoGroup} setSelectedImage={setSelectedImage} filterChips={filterChips} characters={characters} onRemoveCharacter={removeCharacterChip} characterNotice={characterNotice} onSearchAsWords={searchAsWords} people={people} onRemovePerson={removePersonChip} onClearFilters={clearFilters} activeFilterCount={activeFilterCount} filtersOpen={searchFilters.isOpen} onToggleFilters={searchFilters.toggleOpen} isBrowsing={isBrowsing} browseSort={browseSort} onBrowseSortChange={setBrowseSort} browseTotal={browseTotal} showBrowseHint={showBrowseHint} onDismissBrowseHint={dismissBrowseHint} />
      </main>

      {/* Back to the search box from far down in the results (the Terminal theme's console has its own button) */}
      {uiTheme !== 'terminal' && (results.length > 0 || isBrowsing) && <BackToTop scrollRef={pageRef} onDone={focusSearchInput} />}

      {/* Background Task Queue Drawer (owner only: a viewer has no queue) */}
      {isOwner && (
        <QueueDrawer
          isOpen={queue.isDrawerOpen}
          onClose={() => queue.setIsDrawerOpen(false)}
          queue={queue}
          uiTheme={uiTheme}
          onOpenSettings={openSettings}
        />
      )}

      {/* Model Switch Safeguard Warning Modal */}
      <ModelSwitchWarningModal
        isOpen={modelSwitchWarning.isOpen}
        mode={modelSwitchWarning.mode}
        targetModel={modelSwitchWarning.targetModel}
        activeTask={queue.activeTask}
        pendingCount={queue.pendingCount}
        onConfirmCancelAndSwitch={async () => {
          if (queue.activeTask) {
            await queue.cancelTask(queue.activeTask.id);
          }
          setTimeout(() => {
            executeModelSwitch(modelSwitchWarning.targetModel, false);
          }, 350);
        }}
        onConfirmProceedWithQueued={() => {
          executeModelSwitch(modelSwitchWarning.targetModel, false);
        }}
        onConfirmClearQueueAndSwitch={() => {
          executeModelSwitch(modelSwitchWarning.targetModel, true);
        }}
        onClose={() => setModelSwitchWarning(prev => ({ ...prev, isOpen: false }))}
        uiTheme={uiTheme}
      />
    </div>
  );

  // The components below read whether the library is a read-only copy from here (useReplica), whether finding anime
  // characters is ready (useCharactersReady) and whether people may be shown (usePeopleReady)
  return (
    <ReplicaContext.Provider value={replicaInfo}>
      <CharactersReadyContext.Provider value={charactersReady}>
        <PeopleReadyContext.Provider value={peopleReady}>
          <UpdatesContext.Provider value={updates}>{content}</UpdatesContext.Provider>
        </PeopleReadyContext.Provider>
      </CharactersReadyContext.Provider>
    </ReplicaContext.Provider>
  );
}

export default App;
