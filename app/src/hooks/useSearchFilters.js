import { useState, useMemo, useRef, useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { API_BASE } from '../config';
import { apiFetch } from '../utils/api';
import { formatNumber } from '../utils/formatters';
import { useSession } from '../session/sessionContext';
import { isReadOnlyRefusal, readOnlyMessage, readRefusalBody } from '../utils/replica';
import i18n from '../i18n';
import {
  buildFilterChips,
  buildRequestFilters,
  charactersKey,
  cleanDate,
  countActiveFilters,
  countMissingDetails,
  hasDetailsFilter,
  resolveDatePreset,
  toggleFolderSelection
} from '../utils/searchFilters';
import { togglePlaceSelection } from '../utils/placeNames';
import {
  MAX_CHARACTERS,
  addCharacter as addToSelection,
  isCharacterSelected,
  removeCharacter as removeFromSelection,
  syncCharacters as syncSelection
} from '../utils/characterNames';
import { choosePeople, removeSelectedPerson, syncSelectedPeople } from '../utils/peopleSelection';

// Stands in for the selected places when the session may not use places: the request, the count and the
// chips are all built from it, so no `places` filter is ever sent without the permission.
const NO_PLACES = Object.freeze([]);
// The same for the characters while finding them is not on (or not ready): nothing selected, nothing sent.
const NO_CHARACTERS = Object.freeze([]);
// And for the people while People in photos is not ready or the session may not see them.
const NO_PEOPLE = Object.freeze([]);

const toggleInList = (list, value) => (list.includes(value) ? list.filter(item => item !== value) : [...list, value]);

// State of the search filters, the request object derived from it, the pills shown for active
// filters and the filter-options data (formats, years, coverage) loaded while the panel is open.
// Nothing here is persisted: filters reset when the app restarts.
// `activeTaskId` is the id of the running background task; `scanActive` is true while a media
// details scan (SCAN_MEDIA_INFO) is running or waiting in the queue. `readOnly`: the library is a read-only
// copy, whose media details can't be read here (the scan is never started). `charactersReady`: finding anime
// characters is on and ready (status.characters_ready); without it no character is selected or sent. `peopleReady`:
// the same for the people (status.people_ready, and the session may see them).
export const useSearchFilters = ({ setToast, activeTaskId = null, scanActive = false, readOnly = false, charactersReady = false, peopleReady = false } = {}) => {
  // Only the filter chips are derived text, so only they need `t`: it changes when the language does,
  // and that is what updates the chips (and the memoized results grid they are passed to).
  const { t } = useTranslation('filters');
  const { isOwner, may } = useSession();
  const placesAllowed = may('places');
  const [mediaType, setMediaType] = useState(null);
  const [folders, setFolders] = useState([]);
  const [datePreset, setDatePresetState] = useState(null);
  const [dateFrom, setDateFrom] = useState(null);
  const [dateTo, setDateTo] = useState(null);
  const [orientations, setOrientations] = useState([]);
  const [formats, setFormats] = useState([]);
  const [minMegapixels, setMinMegapixels] = useState(null);
  const [duplicates, setDuplicates] = useState([]);
  // Selected places as { id, en, zh }: the names are kept so the chips do not need the options.
  const [selectedPlaces, setPlaces] = useState([]);
  const places = placesAllowed ? selectedPlaces : NO_PLACES;
  // Selected characters as toCharacterEntry entries (the names are kept for the chips). The ref is the truth: the
  // search box adds a character and needs the request that goes with it before the state has rendered.
  const [selectedCharacters, setSelectedCharacters] = useState(NO_CHARACTERS);
  const selectedCharactersRef = useRef(NO_CHARACTERS);
  const characters = charactersReady ? selectedCharacters : NO_CHARACTERS;
  // Selected people as { id, name }, at most ten; the ref for the same reason as the characters'.
  const [selectedPeople, setSelectedPeople] = useState(NO_PEOPLE);
  const selectedPeopleRef = useRef(NO_PEOPLE);
  const people = peopleReady ? selectedPeople : NO_PEOPLE;
  const [isOpen, setIsOpen] = useState(false);

  const [options, setOptions] = useState(null);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [optionsFailed, setOptionsFailed] = useState(false);
  const [isStartingScan, setIsStartingScan] = useState(false);
  const optionsSeq = useRef(0);
  const setToastRef = useRef(setToast);
  setToastRef.current = setToast;

  const filterState = useMemo(
    () => ({ mediaType, folders, datePreset, dateFrom, dateTo, orientations, formats, minMegapixels, duplicates, places, characters, people }),
    [mediaType, folders, datePreset, dateFrom, dateTo, orientations, formats, minMegapixels, duplicates, places, characters, people]
  );
  // The state of the last render and whether characters count, for requestFiltersWith below.
  const filterStateRef = useRef(filterState);
  filterStateRef.current = filterState;
  const charactersReadyRef = useRef(charactersReady);
  charactersReadyRef.current = charactersReady;
  const peopleReadyRef = useRef(peopleReady);
  peopleReadyRef.current = peopleReady;

  // Null while nothing is active; the same object while the filter state is unchanged.
  const requestFilters = useMemo(() => buildRequestFilters(filterState), [filterState]);
  const activeCount = useMemo(() => countActiveFilters(filterState), [filterState]);

  const toggleFolder = useCallback((path) => {
    setFolders(prev => toggleFolderSelection(prev, path));
  }, []);

  // `node` is a place of the filter options ({ id, en, zh, ... }).
  const togglePlace = useCallback((node) => {
    setPlaces(prev => togglePlaceSelection(prev, node));
  }, []);

  // The request filters the search will carry with the characters and people selected now (the other filters as last
  // rendered).
  const currentRequestFilters = useCallback(() => buildRequestFilters({
    ...filterStateRef.current,
    characters: charactersReadyRef.current ? selectedCharactersRef.current : NO_CHARACTERS,
    people: peopleReadyRef.current ? selectedPeopleRef.current : NO_PEOPLE
  }), []);

  // Changes the selection at once (the ref) and in the state. `change` gets the current list and returns the new
  // one, or the same one when nothing changes. Returns { filters, key, changed }: the request filters and the
  // charactersKey that hold afterwards, so a search can start now instead of after the next render.
  const changeCharacters = useCallback((change) => {
    const previous = selectedCharactersRef.current;
    const next = change(previous);
    const changed = next !== previous;
    if (changed) {
      selectedCharactersRef.current = next;
      setSelectedCharacters(next);
    }
    return { filters: currentRequestFilters(), key: charactersKey(next), changed };
  }, [currentRequestFilters]);

  // `character` is a suggestion or a node of the filter options ({ id, en, zh, name, own }). Status: 'added',
  // 'present' (it was selected already) or 'full' (ten are selected; says so in a toast).
  const addCharacter = useCallback((character) => {
    const present = isCharacterSelected(selectedCharactersRef.current, character.id);
    const result = changeCharacters(list => addToSelection(list, character));
    let status = 'added';
    if (present) status = 'present';
    else if (!result.changed) status = 'full';
    if (status === 'full') setToastRef.current?.({ message: i18n.t('filters:character.limit', { max: MAX_CHARACTERS }), type: 'info' });
    return { ...result, status };
  }, [changeCharacters]);

  const removeCharacter = useCallback((id) => changeCharacters(list => removeFromSelection(list, id)), [changeCharacters]);

  const toggleCharacter = useCallback((character) => {
    if (isCharacterSelected(selectedCharactersRef.current, character.id)) removeCharacter(character.id);
    else addCharacter(character);
  }, [addCharacter, removeCharacter]);

  const clearCharacters = useCallback(() => changeCharacters(list => (list.length === 0 ? list : NO_CHARACTERS)), [changeCharacters]);

  // `known`: every character there is (the Characters window just read them). A selected one that was renamed gets its
  // new name; one of the user's own that was deleted goes. Listed ones stay: without pictures they are not in the list.
  const syncCharacters = useCallback((known) => changeCharacters(list => syncSelection(list, known)), [changeCharacters]);

  // Finding characters turned off (or the backend lost it): the chips are gone with it, and do not come back when
  // it is turned on again.
  useEffect(() => {
    if (!charactersReady && selectedCharactersRef.current.length > 0) {
      selectedCharactersRef.current = NO_CHARACTERS;
      setSelectedCharacters(NO_CHARACTERS);
    }
  }, [charactersReady]);

  // Like changeCharacters, for the people: { filters, changed }.
  const changePeople = useCallback((change) => {
    const previous = selectedPeopleRef.current;
    const next = change(previous);
    const changed = next !== previous;
    if (changed) {
      selectedPeopleRef.current = next;
      setSelectedPeople(next);
    }
    return { filters: currentRequestFilters(), changed };
  }, [currentRequestFilters]);

  // `persons` ({ id, name }) replace the selection.
  const setPeople = useCallback((persons) => changePeople(() => choosePeople(persons)), [changePeople]);
  const removePerson = useCallback((id) => changePeople(list => removeSelectedPerson(list, id)), [changePeople]);
  const clearPeople = useCallback(() => changePeople(list => (list.length === 0 ? list : NO_PEOPLE)), [changePeople]);
  // `known`: every person there is, read again after a change: new names come along, deleted people go.
  const syncPeople = useCallback((known) => changePeople(list => syncSelectedPeople(list, known)), [changePeople]);

  useEffect(() => {
    if (!peopleReady && selectedPeopleRef.current.length > 0) {
      selectedPeopleRef.current = NO_PEOPLE;
      setSelectedPeople(NO_PEOPLE);
    }
  }, [peopleReady]);

  // A preset fills in the dates now (relative presets are fixed to the day they were chosen);
  // 'custom' keeps the dates already shown so the inputs start from the current range.
  const setDatePreset = useCallback((preset) => {
    if (!preset) {
      setDatePresetState(null);
      setDateFrom(null);
      setDateTo(null);
      return;
    }
    if (preset === 'custom') {
      setDatePresetState('custom');
      return;
    }
    const range = resolveDatePreset(preset);
    if (!range) return;
    setDatePresetState(preset);
    setDateFrom(range.from);
    setDateTo(range.to);
  }, []);

  // Either end may be empty. A range typed backwards is swapped when the request is built.
  const setCustomDate = useCallback(({ from = null, to = null } = {}) => {
    setDatePresetState('custom');
    setDateFrom(cleanDate(from));
    setDateTo(cleanDate(to));
  }, []);

  const toggleOrientation = useCallback((value) => setOrientations(prev => toggleInList(prev, value)), []);
  const toggleFormat = useCallback((value) => setFormats(prev => toggleInList(prev, value)), []);
  const toggleDuplicate = useCallback((value) => setDuplicates(prev => toggleInList(prev, value)), []);

  const clearAll = useCallback(() => {
    setMediaType(null);
    setFolders(prev => (prev.length === 0 ? prev : []));
    setDatePresetState(null);
    setDateFrom(null);
    setDateTo(null);
    setOrientations(prev => (prev.length === 0 ? prev : []));
    setFormats(prev => (prev.length === 0 ? prev : []));
    setMinMegapixels(null);
    setDuplicates(prev => (prev.length === 0 ? prev : []));
    setPlaces(prev => (prev.length === 0 ? prev : []));
    if (selectedCharactersRef.current.length > 0) {
      selectedCharactersRef.current = NO_CHARACTERS;
      setSelectedCharacters(NO_CHARACTERS);
    }
    if (selectedPeopleRef.current.length > 0) {
      selectedPeopleRef.current = NO_PEOPLE;
      setSelectedPeople(NO_PEOPLE);
    }
  }, []);

  const chipActions = useMemo(() => ({
    removeMediaType: () => setMediaType(null),
    removeFolder: (path) => setFolders(prev => prev.filter(item => item !== path)),
    removeDate: () => {
      setDatePresetState(null);
      setDateFrom(null);
      setDateTo(null);
    },
    removeOrientations: () => setOrientations([]),
    removeFormats: () => setFormats([]),
    removeMegapixels: () => setMinMegapixels(null),
    removeDuplicate: (kind) => setDuplicates(prev => prev.filter(item => item !== kind)),
    removePlace: (id) => setPlaces(prev => prev.filter(entry => entry.id !== id))
  }), []);

  // Labels of the formats in the index, as the backend names them. Keyed by a string so the chips
  // (and the memoized results console they are passed to) only change when a label does.
  const formatLabelsKey = options?.formats ? JSON.stringify(options.formats.map(item => [item.id, item.label])) : '';
  const formatLabels = useMemo(
    () => (formatLabelsKey ? Object.fromEntries(JSON.parse(formatLabelsKey)) : null),
    [formatLabelsKey]
  );

  const chips = useMemo(
    () => buildFilterChips(filterState, chipActions, formatLabels, t, i18n.language),
    [filterState, chipActions, formatLabels, t]
  );

  const detailsFilterActive = hasDetailsFilter(requestFilters);
  const missingDetails = countMissingDetails(options);

  // A sentence, derived here so it follows the language; null while there is no error.
  const optionsError = optionsFailed ? t('messages:searchFilters.optionsError') : null;

  const open = useCallback(() => setIsOpen(true), []);
  const close = useCallback(() => setIsOpen(false), []);
  const toggleOpen = useCallback(() => setIsOpen(prev => !prev), []);

  const loadOptions = useCallback(async () => {
    const seq = ++optionsSeq.current;
    setOptionsLoading(true);
    setOptionsFailed(false);
    try {
      const res = await apiFetch(`${API_BASE}/search/filter-options`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (seq !== optionsSeq.current) return;
      setOptions(data);
    } catch (err) {
      console.error(err);
      if (seq !== optionsSeq.current) return;
      setOptionsFailed(true);
    } finally {
      if (seq === optionsSeq.current) setOptionsLoading(false);
    }
  }, []);

  // Load when the panel opens. Closing it drops any response still on its way.
  useEffect(() => {
    if (isOpen) {
      loadOptions();
    } else {
      optionsSeq.current += 1;
    }
  }, [isOpen, loadOptions]);

  // A finished background task (an index run or a media details scan) changes the counts. Reload
  // while the panel is open, or while a details filter is active (the "no matches" hint uses them).
  // Detected both by the running task changing and by the scan leaving the queue.
  const previousTaskId = useRef(activeTaskId);
  const previousScanActive = useRef(scanActive);
  useEffect(() => {
    const taskChanged = Boolean(previousTaskId.current) && previousTaskId.current !== activeTaskId;
    const scanFinished = previousScanActive.current && !scanActive;
    previousTaskId.current = activeTaskId;
    previousScanActive.current = scanActive;
    if ((taskChanged || scanFinished) && (isOpen || detailsFilterActive)) loadOptions();
  }, [activeTaskId, scanActive, isOpen, detailsFilterActive, loadOptions]);

  // Starts the media details scan. `autoFor` is the number of files an automatic start is for: it
  // changes the toast, and an automatic start says nothing when a scan was already queued.
  const requestScan = useCallback(async (autoFor = null) => {
    if (!isOwner || readOnly) return;
    setIsStartingScan(true);
    try {
      const res = await apiFetch(`${API_BASE}/index/media-info/scan`, { method: 'POST' });
      if (!res.ok) {
        if (isReadOnlyRefusal(await readRefusalBody(res))) {
          setToastRef.current?.({ message: readOnlyMessage(), type: 'error' });
          return;
        }
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      if (data?.status === 'duplicate') {
        if (autoFor === null) setToastRef.current?.({ message: i18n.t('messages:searchFilters.scanAlreadyRunning'), type: 'info' });
      } else if (autoFor === null) {
        setToastRef.current?.({ message: i18n.t('messages:searchFilters.scanStarted'), type: 'info' });
      } else {
        setToastRef.current?.({
          message: i18n.t('messages:searchFilters.scanStartedFor', { count: autoFor, formatted: formatNumber(autoFor) }),
          type: 'info'
        });
      }
    } catch (err) {
      console.error(err);
      setToastRef.current?.({ message: i18n.t('messages:searchFilters.scanFailed'), type: 'error' });
    } finally {
      setIsStartingScan(false);
    }
  }, [isOwner, readOnly]);

  const readDetailsNow = useCallback(() => requestScan(), [requestScan]);

  // Files without media details are skipped by the date, orientation and resolution filters. The
  // scan only reads file headers, so start it by itself the first time the options show some are
  // missing: at most once per app session, and not when a scan is already queued or running.
  const scanActiveRef = useRef(scanActive);
  scanActiveRef.current = scanActive;
  const autoReadDecided = useRef(false);
  useEffect(() => {
    if (!options || autoReadDecided.current) return;
    const missing = countMissingDetails(options);
    if (missing <= 0) return;
    autoReadDecided.current = true;
    if (!scanActiveRef.current) requestScan(missing);
  }, [options, requestScan]);

  return {
    mediaType,
    folders,
    datePreset,
    dateFrom,
    dateTo,
    orientations,
    formats,
    minMegapixels,
    duplicates,
    places,
    characters,
    people,
    requestFilters,
    activeCount,
    chips,
    setMediaType,
    toggleFolder,
    setDatePreset,
    setCustomDate,
    toggleOrientation,
    toggleFormat,
    setMinMegapixels,
    toggleDuplicate,
    togglePlace,
    toggleCharacter,
    addCharacter,
    removeCharacter,
    clearCharacters,
    syncCharacters,
    setPeople,
    removePerson,
    clearPeople,
    syncPeople,
    clearAll,
    isOpen,
    open,
    close,
    toggleOpen,
    options,
    optionsLoading,
    optionsError,
    loadOptions,
    readDetailsNow,
    isStartingScan,
    scanActive,
    missingDetails,
    detailsFilterActive
  };
};
