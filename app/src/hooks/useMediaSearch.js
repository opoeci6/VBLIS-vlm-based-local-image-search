import { useState, useMemo, useRef, useCallback, useEffect } from 'react';
import { API_BASE } from '../config';
import { annotateDuplicates, groupVideoResults, getImageResults, countSearchResults } from '../utils/searchResults';
import { useProgressiveList } from './useProgressiveList';
import { apiFetch } from '../utils/api';
import { errorText } from '../utils/backendText';
import { formatVideoTimestamp } from '../utils/formatters';
import { getFileName } from '../utils/media';
import { readJson, writeJson } from '../utils/storage';
import i18n from '../i18n';

// Wait this long after the last filter change before re-running the current search.
const FILTER_RERUN_DELAY_MS = 250;

export const SEARCH_TUNING_DEFAULTS = { minScore: 0.10, minSimilarity: 0.70, maxResults: 50 };
export const VIDEO_GROUP_PAGE = 24;

const SEARCH_TUNING_KEY = 'search_tuning';

const isNumberInRange = (value, min, max) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;

// Each saved field is checked on its own against its slider's range; a bad one falls back to its default.
const loadSearchTuning = () => {
  const saved = readJson(SEARCH_TUNING_KEY, null);
  const source = saved && typeof saved === 'object' ? saved : {};
  const { minScore, minSimilarity, maxResults } = source;
  return {
    minScore: isNumberInRange(minScore, 0.01, 0.95) ? minScore : SEARCH_TUNING_DEFAULTS.minScore,
    minSimilarity: isNumberInRange(minSimilarity, 0.30, 0.95) ? minSimilarity : SEARCH_TUNING_DEFAULTS.minSimilarity,
    maxResults: isNumberInRange(maxResults, 0, 250) && Number.isInteger(maxResults) && maxResults % 5 === 0
      ? maxResults
      : SEARCH_TUNING_DEFAULTS.maxResults,
  };
};

const postJson = (path, body) => apiFetch(`${API_BASE}${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body)
});

// What to tell the user when a text search failed: the backend's own message when it sent one (translated when
// it has a code), otherwise a generic sentence.
const searchFailureMessage = (err) => errorText(err?.body, i18n.t('messages:mediaSearch.searchFailed'));

// `filters` is the request object from useSearchFilters (null when no filter is active). It is
// sent with every search and, when it changes, the search behind the current results is re-run.
export const useMediaSearch = ({ setToast, onSearchStart, onClose, filters = null }) => {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState([]);
  const [isSearching, setIsSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [showSearchResults, setShowSearchResults] = useState(false);
  // The three search sliders are remembered across restarts.
  const [savedTuning] = useState(loadSearchTuning);
  const [minScore, setMinScore] = useState(savedTuning.minScore);
  const [minSimilarity, setMinSimilarity] = useState(savedTuning.minSimilarity);
  const [maxResults, setMaxResults] = useState(savedTuning.maxResults);
  const [visibleResultsCount, setVisibleResultsCount] = useState(80);
  const [visibleVideoCount, setVisibleVideoCount] = useState(VIDEO_GROUP_PAGE);
  const [imageSearchContext, setImageSearchContext] = useState(null);
  // Sort order of "browse the library" (an empty Search). Not saved across restarts. The ref lets the
  // stable setBrowseSort see the latest value.
  const [browseSort, setBrowseSortState] = useState('newest');
  const browseSortRef = useRef('newest');
  // The hint under the Library header is closed with its x until the next empty Search starts a browse.
  const [browseHintDismissed, setBrowseHintDismissed] = useState(false);
  const rerunBrowseRef = useRef(null);
  // Request body of the last submitted text search, so it can be re-run after the index changes.
  const lastTextSearchBody = useRef(null);
  // How the current results were produced: { kind: 'text' | 'image', topK, minScore, query, queryRef },
  // or { kind: 'browse', sort, total } for the library without a query (it has no limit).
  // Refresh and "find more frames" reuse the minimum that search used, not the slider's current value.
  // Kept in state for rendering and mirrored in a ref so the callbacks below can stay stable.
  const [searchInfo, setSearchInfo] = useState(null);
  const searchInfoRef = useRef(null);
  const [expandedFramesByPath, setExpandedFramesByPath] = useState({});
  const [expandingVideoPath, setExpandingVideoPath] = useState(null);
  // Bumped whenever the results are replaced or cleared, so late expand responses can be dropped.
  const generation = useRef(0);
  // Paths with an expand request in flight; replaced on reset so old requests cannot block new ones.
  const expandInFlight = useRef(new Set());
  const setToastRef = useRef(setToast);
  setToastRef.current = setToast;
  // Read when a request is built, so callbacks need not be recreated when the filters change.
  const filtersRef = useRef(null);
  filtersRef.current = filters ?? null;
  const hasSearchedRef = useRef(false);
  hasSearchedRef.current = hasSearched;
  // Every search-type request (search, image search, refresh, filter re-run) takes the next number;
  // only the response of the latest one is applied, so a slow older request cannot overwrite it.
  const searchSeq = useRef(0);
  // The latest search-type request while it is in flight: its number and the filters it was sent with.
  const pendingSearch = useRef(null);
  // Number of the request whose results were applied last.
  const appliedSeq = useRef(0);
  const filtersKey = filters ? JSON.stringify(filters) : '';
  const filtersKeyRef = useRef(filtersKey);
  filtersKeyRef.current = filtersKey;
  // The filters key the current results are in step with. A change of the filters that differs from it re-runs the
  // search; a search that was started with filters of its own (searchWith) sets it first, so the change that comes
  // with it is not answered by a second request.
  const appliedFiltersKey = useRef(filtersKey);
  const rerunForFiltersRef = useRef(null);
  const filterRerunTimer = useRef(null);

  useEffect(() => {
    writeJson(SEARCH_TUNING_KEY, { minScore, minSimilarity, maxResults });
  }, [minScore, minSimilarity, maxResults]);

  const resetSearchTuning = useCallback(() => {
    setMinScore(SEARCH_TUNING_DEFAULTS.minScore);
    setMinSimilarity(SEARCH_TUNING_DEFAULTS.minSimilarity);
    setMaxResults(SEARCH_TUNING_DEFAULTS.maxResults);
  }, []);

  const imageResults = useMemo(
    () => getImageResults(results),
    [results]
  );

  const visibleImageResults = useMemo(
    () => imageResults.slice(0, visibleResultsCount),
    [imageResults, visibleResultsCount]
  );


  const { sentinelRef, sentinelTerminalRef } = useProgressiveList({
    items: imageResults,
    visibleCount: visibleResultsCount,
    setVisibleCount: setVisibleResultsCount
  });

  const videoGroups = useMemo(
    () => groupVideoResults(results, expandedFramesByPath),
    [results, expandedFramesByPath]
  );

  const visibleVideoGroups = useMemo(
    () => videoGroups.slice(0, visibleVideoCount),
    [videoGroups, visibleVideoCount]
  );

  const showMoreVideos = useCallback(
    () => setVisibleVideoCount(n => n + VIDEO_GROUP_PAGE),
    []
  );

  const queryRef = searchInfo?.queryRef ?? null;
  const isBrowsing = searchInfo?.kind === 'browse';
  const browseTotal = isBrowsing ? searchInfo.total : null;
  const showBrowseHint = isBrowsing && !browseHintDismissed;
  // A browse has no query to find more frames for.
  const canExpandVideos = !isBrowsing && results.length > 0 && Boolean(queryRef || searchInfo?.query);

  const dismissBrowseHint = useCallback(() => setBrowseHintDismissed(true), []);

  // Forget everything tied to the current results (expansions, in-flight requests, query ref).
  const resetSearchState = () => {
    generation.current += 1;
    expandInFlight.current = new Set();
    searchInfoRef.current = null;
    setSearchInfo(null);
    setExpandedFramesByPath({});
    setExpandingVideoPath(null);
  };

  const applyResults = (data, info, seq) => {
    appliedSeq.current = seq;
    resetSearchState();
    const nextInfo = { ...info, queryRef: data.query_ref ?? null };
    searchInfoRef.current = nextInfo;
    setSearchInfo(nextInfo);
    setResults(annotateDuplicates(data.results));
  };

  const withCurrentFilters = (body) => (filtersRef.current ? { ...body, filters: filtersRef.current } : body);

  // `explicit` is undefined for the filters the search box was rendered with, else the filters of the request (null:
  // none). A search for a chip just added from the search box has them before the render that brings them.
  const withFilters = (body, explicit) => (explicit === undefined ? withCurrentFilters(body) : explicit ? { ...body, filters: explicit } : body);
  const keyOf = (value) => (value ? JSON.stringify(value) : '');

  const cancelFilterRerun = useCallback(() => {
    if (filterRerunTimer.current) {
      clearTimeout(filterRerunTimer.current);
      filterRerunTimer.current = null;
    }
  }, []);

  // Start a search-type request: drops a pending filter re-run and makes older responses stale.
  // `sameSearch`: the request repeats the search behind the current results (a filter re-run), so
  // the view still matches searchInfoRef if it fails.
  const beginSearch = (sameSearch = false, explicit = undefined) => {
    cancelFilterRerun();
    searchSeq.current += 1;
    if (explicit !== undefined) {
      filtersKeyRef.current = keyOf(explicit);
      appliedFiltersKey.current = filtersKeyRef.current;
    }
    pendingSearch.current = { seq: searchSeq.current, filtersKey: filtersKeyRef.current, sameSearch };
    return searchSeq.current;
  };

  // Re-run the search behind the current results once the filter changes settle.
  const scheduleFilterRerun = useCallback(() => {
    cancelFilterRerun();
    filterRerunTimer.current = setTimeout(() => {
      filterRerunTimer.current = null;
      rerunForFiltersRef.current?.();
    }, FILTER_RERUN_DELAY_MS);
  }, [cancelFilterRerun]);

  // End of a request, in its finally block. Does nothing for a request a newer one overtook.
  // When the filters changed while this one was in flight, its results were produced with the old
  // filters: re-run it (through its own reference) with the new ones.
  const settleSearch = (seq) => {
    if (seq !== searchSeq.current) return;
    const pending = pendingSearch.current;
    pendingSearch.current = null;
    setIsSearching(false);
    if (pending && (appliedSeq.current === seq || pending.sameSearch) && pending.filtersKey !== filtersKeyRef.current && searchInfoRef.current) {
      scheduleFilterRerun();
    }
  };

  // Called when the results are cleared: nothing in flight may bring them back.
  const cancelPendingSearches = useCallback(() => {
    cancelFilterRerun();
    searchSeq.current += 1;
    pendingSearch.current = null;
    setIsSearching(false);
  }, [cancelFilterRerun]);

  // Posts a text search with the current filters. Returns false when a newer search made the
  // response stale and it was dropped. Throws on an HTTP error (with `body`, the backend's JSON
  // answer, when it sent one), so the caller can say what failed.
  const postTextSearch = async (body, seq, explicit) => {
    const res = await postJson('/search', withFilters(body, explicit));
    if (seq !== searchSeq.current) return false;
    if (!res.ok) {
      const failure = await res.json().catch(() => null);
      const error = new Error(`Search failed with HTTP ${res.status}`);
      error.body = failure;
      throw error;
    }
    const data = await res.json();
    if (seq !== searchSeq.current) return false;
    applyResults(data, { kind: 'text', topK: body.top_k, minScore: body.min_score, query: body.query }, seq);
    return true;
  };

  // Posts /browse (the library without a query) with the current filters and applies the response.
  // Returns false when a newer request made the response stale and it was dropped. Throws on an
  // HTTP error, so the caller can say what failed.
  // The library is never limited: Max Results does not apply, so the request has no top_k.
  const postBrowse = async (sort, seq, explicit) => {
    const res = await postJson('/browse', withFilters({ sort }, explicit));
    if (seq !== searchSeq.current) return false;
    if (!res.ok) throw new Error(`Browse failed with HTTP ${res.status}`);
    const data = await res.json();
    if (seq !== searchSeq.current) return false;
    const total = typeof data.total === 'number' ? data.total : countSearchResults(data.results);
    applyResults(data, { kind: 'browse', sort, total }, seq);
    return true;
  };

  // Repeat the browse behind the current results (new sort, refresh or filter change).
  // `onFailure` runs when the request failed and no newer request has taken over.
  const rerunBrowse = async (sort, { onFailure, sameSearch = true, resetVisible = false }) => {
    const seq = beginSearch(sameSearch);
    setIsSearching(true);
    try {
      if (await postBrowse(sort, seq) && resetVisible) {
        setVisibleResultsCount(80);
        setVisibleVideoCount(VIDEO_GROUP_PAGE);
      }
    } catch (err) {
      console.error(err);
      if (seq === searchSeq.current) onFailure();
    } finally {
      settleSearch(seq);
    }
  };

  // Restores the sort toggle when changing the sort failed, so it matches the results again.
  const rerunBrowseWithSort = (sort, previousSort) => rerunBrowse(sort, {
    resetVisible: true,
    onFailure: () => {
      browseSortRef.current = previousSort;
      setBrowseSortState(previousSort);
      setToastRef.current({ message: i18n.t('messages:mediaSearch.sortChangeFailed'), type: 'error' });
    }
  });
  rerunBrowseRef.current = rerunBrowseWithSort;

  // Stable. Changing the sort re-runs the browse behind the current results; otherwise it only
  // sets the order the next empty Search will use.
  const setBrowseSort = useCallback((next) => {
    if ((next !== 'newest' && next !== 'oldest') || next === browseSortRef.current) return;
    const previous = browseSortRef.current;
    browseSortRef.current = next;
    setBrowseSortState(next);
    const info = searchInfoRef.current;
    if (info?.kind === 'browse' && hasSearchedRef.current) rerunBrowseRef.current?.(next, previous);
  }, []);

  // An empty Search shows the library, newest or oldest first, instead of doing nothing.
  const startBrowse = async (explicit) => {
    onSearchStart?.();
    const seq = beginSearch(false, explicit);
    setIsSearching(true);
    setHasSearched(true);
    setImageSearchContext(null);
    setVisibleResultsCount(80);
    setVisibleVideoCount(VIDEO_GROUP_PAGE);
    setBrowseHintDismissed(false);
    setQuery('');
    lastTextSearchBody.current = null;
    try {
      if (await postBrowse(browseSort, seq, explicit)) setShowSearchResults(true);
    } catch (err) {
      console.error(err);
      if (seq === searchSeq.current) setToast({ message: i18n.t('messages:mediaSearch.libraryLoadFailed'), type: 'error' });
    } finally {
      settleSearch(seq);
    }
  };

  // Runs the search for `text` (the library when it is blank). `explicit`: the filters of the request, when they are
  // not the ones rendered yet.
  const runSearch = async (text, explicit) => {
    if (!text.trim()) {
      await startBrowse(explicit);
      return;
    }

    onSearchStart?.();
    const seq = beginSearch(false, explicit);
    setIsSearching(true);
    setHasSearched(true);
    setImageSearchContext(null);
    setVisibleResultsCount(80);
    setVisibleVideoCount(VIDEO_GROUP_PAGE);
    const body = { query: text, top_k: parseInt(maxResults) === 0 ? 20000 : parseInt(maxResults), min_score: parseFloat(minScore) };
    lastTextSearchBody.current = body;
    try {
      if (await postTextSearch(body, seq, explicit)) setShowSearchResults(true);
    } catch (err) {
      console.error(err);
      if (seq === searchSeq.current) setToast({ message: searchFailureMessage(err), type: 'error' });
    } finally {
      settleSearch(seq);
    }
  };

  const handleSearch = async (e) => {
    e.preventDefault();
    await runSearch(query);
  };

  // Stable. Runs a search for `query` (the library when blank) with the request filters `filters` instead of the
  // rendered ones, and shows `query` in the box. For a change the search box makes to the filters (a character
  // picked), which the search must not wait for: the filters change that comes with it re-runs nothing.
  const searchWithRef = useRef(null);
  searchWithRef.current = (text, explicit) => {
    setQuery(text);
    return runSearch(text, explicit ?? null);
  };
  const searchWith = useCallback((text, explicit) => searchWithRef.current(text, explicit), []);

  const handleImageDrop = async (file) => {
    if (!file.type.startsWith('image/')) {
      setToast({ message: i18n.t('messages:mediaSearch.dropImage'), type: 'error' });
      return;
    }

    lastTextSearchBody.current = null;
    onSearchStart?.();
    const seq = beginSearch();
    setIsSearching(true);
    setHasSearched(true);
    setImageSearchContext(file.name);
    setVisibleResultsCount(80);
    setVisibleVideoCount(VIDEO_GROUP_PAGE);
    setQuery('');

    try {
      const formData = new FormData();
      formData.append('file', file);
      if (filtersRef.current) formData.append('filters', JSON.stringify(filtersRef.current));
      // We can also append top_k and min_score if the API takes them as form fields or query params
      // Our API takes them as query params in the new endpoint if we defined it that way
      const url = new URL(`${API_BASE}/search/image`);
      const topK = parseInt(maxResults) === 0 ? 20000 : parseInt(maxResults);
      const imageMinScore = parseFloat(minSimilarity);
      url.searchParams.append('top_k', topK);
      url.searchParams.append('min_score', imageMinScore);

      const res = await apiFetch(url.toString(), {
        method: 'POST',
        body: formData
      });

      const data = await res.json();
      if (seq !== searchSeq.current) return;
      applyResults(data, { kind: 'image', topK, minScore: imageMinScore }, seq);
      setShowSearchResults(true);
      setToast({ message: i18n.t('messages:mediaSearch.foundSimilar', { count: countSearchResults(data.results) }), type: 'success' });
    } catch (err) {
      console.error(err);
      if (seq === searchSeq.current) setToast({ message: i18n.t('messages:mediaSearch.imageSearchFailed'), type: 'error' });
    } finally {
      settleSearch(seq);
    }
  };

  // A picture search with a picture (or video frame) that is in the index: `item` as the full-size view shows it. The
  // results on screen stay until the new ones are there, and after a failure. Resolves to whether it has new results.
  const findSimilar = async (item) => {
    const seq = beginSearch(true);
    setIsSearching(true);
    const topK = parseInt(maxResults) === 0 ? 20000 : parseInt(maxResults);
    const imageMinScore = parseFloat(minSimilarity);
    try {
      // The record id of an image is its path: an item of the folder window has no id.
      const res = await postJson('/search/similar', withCurrentFilters({ id: item.id ?? item.path, top_k: topK, min_score: imageMinScore }));
      if (seq !== searchSeq.current) return false;
      if (!res.ok) {
        setToast({ message: i18n.t(res.status === 404 ? 'messages:mediaSearch.notInIndex' : 'messages:mediaSearch.findSimilarFailed'), type: 'error' });
        return false;
      }
      const data = await res.json();
      if (seq !== searchSeq.current) return false;
      onSearchStart?.();
      lastTextSearchBody.current = null;
      setQuery('');
      setHasSearched(true);
      const name = getFileName(item.path);
      setImageSearchContext(item.media_type === 'video' ? `${name} (${formatVideoTimestamp(item.timestamp_seconds)})` : name);
      setVisibleResultsCount(80);
      setVisibleVideoCount(VIDEO_GROUP_PAGE);
      applyResults(data, { kind: 'image', topK, minScore: imageMinScore }, seq);
      setShowSearchResults(true);
      return true;
    } catch (err) {
      console.error(err);
      if (seq === searchSeq.current) setToast({ message: i18n.t('messages:mediaSearch.findSimilarFailed'), type: 'error' });
      return false;
    } finally {
      settleSearch(seq);
    }
  };

  const handleCloseSearchResults = useCallback(() => {
    lastTextSearchBody.current = null;
    cancelPendingSearches();
    resetSearchState();
    setShowSearchResults(false);
    setResults([]);
    setQuery('');
    setHasSearched(false);
    setImageSearchContext(null);
    onClose?.();
  }, [onClose, cancelPendingSearches]);

  const handleClearImageSearch = () => {
    lastTextSearchBody.current = null;
    cancelPendingSearches();
    resetSearchState();
    setImageSearchContext(null);
    setResults([]);
    setHasSearched(false);
  };

  const clearResults = () => {
    lastTextSearchBody.current = null;
    cancelPendingSearches();
    resetSearchState();
    setResults([]);
    setHasSearched(false);
    setImageSearchContext(null);
  };

  // Re-run the last search after the index changed, so stale hits disappear. Text searches
  // re-post the same request (with the current filters); image searches are re-run from the
  // backend's query_ref and are cleared when that has expired.
  const refreshSearch = async () => {
    const info = searchInfoRef.current;
    if (hasSearched && info?.kind === 'browse') {
      await rerunBrowse(info.sort, { sameSearch: false, onFailure: clearResults });
      return;
    }
    if (hasSearched && imageSearchContext && info?.kind === 'image' && info.queryRef) {
      const seq = beginSearch();
      setIsSearching(true);
      try {
        const res = await postJson('/search/ref', withCurrentFilters({ query_ref: info.queryRef, top_k: info.topK, min_score: info.minScore }));
        if (seq !== searchSeq.current) return;
        if (!res.ok) {
          clearResults();
          return;
        }
        const data = await res.json();
        if (seq !== searchSeq.current) return;
        applyResults(data, { kind: 'image', topK: info.topK, minScore: info.minScore }, seq);
      } catch (err) {
        console.error(err);
        if (seq === searchSeq.current) clearResults();
      } finally {
        settleSearch(seq);
      }
      return;
    }
    const body = lastTextSearchBody.current;
    if (imageSearchContext || !body || !hasSearched) {
      clearResults();
      return;
    }
    const seq = beginSearch();
    resetSearchState();
    setResults([]);
    setIsSearching(true);
    try {
      await postTextSearch(body, seq);
    } catch (err) {
      console.error(err);
      if (seq === searchSeq.current) setToastRef.current({ message: searchFailureMessage(err), type: 'error' });
    } finally {
      settleSearch(seq);
    }
  };

  // Re-run the search behind the current results with the current filters. Uses the saved query
  // reference (no re-embedding); a text search whose reference is gone is posted again by query.
  // Results are replaced only on success: a failure keeps the old ones and shows a toast.
  const rerunForFilters = async () => {
    const info = searchInfoRef.current;
    if (!info || !hasSearchedRef.current) return;
    if (info.kind === 'browse') {
      await rerunBrowse(info.sort, {
        onFailure: () => setToastRef.current({ message: i18n.t('messages:mediaSearch.filtersFailed'), type: 'error' })
      });
      return;
    }
    const base = { kind: info.kind, topK: info.topK, minScore: info.minScore, query: info.query, queryRef: info.queryRef };
    if (base.kind === 'image' && !base.queryRef) {
      // The uploaded image is not kept, so without a reference the search cannot be repeated.
      clearResults();
      return;
    }

    const seq = beginSearch(true);
    setIsSearching(true);
    try {
      let res = null;
      if (base.queryRef) {
        res = await postJson('/search/ref', withCurrentFilters({ query_ref: base.queryRef, top_k: base.topK, min_score: base.minScore }));
        if (seq !== searchSeq.current) return;
        if (res.status === 410 && base.kind === 'image') {
          clearResults();
          return;
        }
      }
      if (!res || res.status === 410) {
        res = await postJson('/search', withCurrentFilters({ query: base.query, top_k: base.topK, min_score: base.minScore }));
        if (seq !== searchSeq.current) return;
      }
      if (!res.ok) {
        setToastRef.current({ message: i18n.t('messages:mediaSearch.filtersFailed'), type: 'error' });
        return;
      }
      const data = await res.json();
      if (seq !== searchSeq.current) return;
      const nextInfo = { kind: base.kind, topK: base.topK, minScore: base.minScore };
      if (base.kind === 'text') nextInfo.query = base.query;
      applyResults(data, nextInfo, seq);
    } catch (err) {
      console.error(err);
      if (seq === searchSeq.current) setToastRef.current({ message: i18n.t('messages:mediaSearch.filtersFailed'), type: 'error' });
    } finally {
      settleSearch(seq);
    }
  };
  rerunForFiltersRef.current = rerunForFilters;

  // When the filters change, re-run the current search once the changes settle. A search still in
  // flight is not touched: when it settles it sees that its filters are out of date (settleSearch).
  useEffect(() => {
    if (appliedFiltersKey.current === filtersKey) return;
    appliedFiltersKey.current = filtersKey;
    cancelFilterRerun();
    if (pendingSearch.current) return;
    if (!hasSearchedRef.current || !searchInfoRef.current) return;
    scheduleFilterRerun();
  }, [filtersKey, cancelFilterRerun, scheduleFilterRerun]);

  // Re-run the search behind the current results (debounced like a filter change), for when the
  // data it depends on changed, e.g. a media details scan finished. Stable. Does nothing without a
  // search behind the view, and while a search is in flight (that one reads the newest data).
  const rerunCurrentSearch = useCallback(() => {
    if (pendingSearch.current || !hasSearchedRef.current || !searchInfoRef.current) return;
    scheduleFilterRerun();
  }, [scheduleFilterRerun]);

  // On unmount: stop the timer and drop any response still on its way.
  useEffect(() => () => {
    cancelFilterRerun();
    searchSeq.current += 1;
    pendingSearch.current = null;
  }, [cancelFilterRerun]);

  const resetSearch = () => {
    clearResults();
    setQuery('');
  };

  // Stable. The characters of a file were corrected in the full-size view: every result of that path (the frames of
  // a video included, found or loaded later) shows the new list from now on. Other results keep their identity, and
  // nothing changes at all when the path is not among the results.
  const patchResults = useCallback((path, fields) => {
    const hasPath = (item) => item.path === path;
    const patched = (item) => (hasPath(item) ? { ...item, ...fields } : item);
    setResults(previous => (previous.some(hasPath) ? previous.map(patched) : previous));
    setExpandedFramesByPath(previous => {
      const entry = previous[path];
      if (!entry?.frames) return previous;
      return { ...previous, [path]: { ...entry, frames: entry.frames.map(patched) } };
    });
  }, []);
  const setResultCharacters = useCallback((path, characters) => patchResults(path, { characters }), [patchResults]);
  // The same for the people of a photo.
  const setResultPeople = useCallback((path, people) => patchResults(path, { people }), [patchResults]);

  // Stable. People in photos was turned off or its data deleted: no result keeps a name, so that none comes back when
  // the feature is turned on again.
  const dropResultPeople = useCallback(() => {
    setResults(previous => (previous.some(item => item.people)
      ? previous.map(item => (item.people ? { ...item, people: undefined } : item))
      : previous));
  }, []);

  // Load every matching frame of one video ("Find more frames"). The search returns only a
  // handful of frames per video; this asks the backend for all frames above the search's minimum.
  const expandVideo = useCallback(async (path) => {
    const info = searchInfoRef.current;
    if (!info || info.kind === 'browse' || !path) return;
    const flight = expandInFlight.current;
    if (flight.has(path)) return;
    flight.add(path);
    const startedGeneration = generation.current;
    setExpandingVideoPath(path);

    const body = { path, min_score: info.minScore };
    if (filtersRef.current?.characters?.length) body.characters = filtersRef.current.characters;
    if (info.queryRef) body.query_ref = info.queryRef;
    if (info.kind === 'text') body.query = info.query;

    let failure = null;
    try {
      const res = await apiFetch(`${API_BASE}/search/video`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (res.status === 410) {
        failure = i18n.t('messages:mediaSearch.searchExpired');
      } else if (!res.ok) {
        failure = i18n.t('messages:mediaSearch.moreFramesFailed');
      } else {
        const data = await res.json();
        if (generation.current !== startedGeneration) return;
        if (!data.frames || data.frames.length === 0) {
          failure = i18n.t('messages:mediaSearch.videoUnavailable');
        } else {
          setExpandedFramesByPath(prev => ({
            ...prev,
            [path]: { frames: data.frames, totalFrames: data.total_frames ?? null }
          }));
        }
      }
    } catch (err) {
      console.error(err);
      failure = i18n.t('messages:mediaSearch.moreFramesFailed');
    } finally {
      flight.delete(path);
      if (generation.current === startedGeneration) {
        setExpandingVideoPath(prev => (prev === path ? null : prev));
      }
    }
    if (failure && generation.current === startedGeneration) {
      setToastRef.current({ message: failure, type: 'error' });
    }
  }, []);

  return {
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
    queryRef,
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
    clearResults,
    refreshSearch,
    rerunCurrentSearch,
    resetSearch
  };
};
