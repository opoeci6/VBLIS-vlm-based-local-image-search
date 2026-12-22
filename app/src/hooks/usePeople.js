import { useCallback, useEffect, useRef, useState } from 'react';
import { estimateSecondsLeft, POLL_INTERVAL_MS } from './useAnimeCharacters';
import { requestJson } from '../utils/serverRequest';
import { keepIfEqual } from '../utils/jsonEqual';

// The readings for the time left are kept this long (as in useAnimeCharacters, so a speed change is followed).
const WINDOW_MS = 30000;

const SCAN_LIVE = new Set(['queued', 'running', 'paused']);

// True while the status can change by itself: a download runs, or the search for faces is waiting, running or
// paused (a paused one can be resumed from the task list, and the section should notice).
export const isPeopleStatusLive = (status) => (
  status?.assets?.state === 'downloading' || SCAN_LIVE.has(status?.scan?.state)
);

const looksLikeStatus = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && ('assets' in value || 'enabled' in value);

// Settings, Search, "People in photos": reads GET /people/status and sends the changes. It works like
// useAnimeCharacters.
//   status        the last answer (null until the first one arrives); keeps its identity while nothing changes
//   secondsLeft   the time left of the search for faces, or null while it is unknown
//   loadFailed    the last read failed
//   isBusy        a change is being sent
//   every action  resolves to { ok: true } or { ok: false, code, message }; a refusal leaves the status as it was
// Reads once when `active` becomes true, and every POLL_INTERVAL_MS only while `active` and a download or the
// search for faces is under way. Every POST that answers with the new status uses it at once. An answer that
// arrives after an unmount, or one older than the last applied, is ignored.
export const usePeople = ({ active = true } = {}) => {
  const [status, setStatus] = useState(null);
  const [secondsLeft, setSecondsLeft] = useState(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busyCount, setBusyCount] = useState(0);
  const mountedRef = useRef(true);
  // Requests are numbered when they start; an answer is applied only when it is newer than the last applied one.
  const startedRef = useRef(0);
  const appliedRef = useRef(0);
  const samplesRef = useRef([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const applyStatus = useCallback((number, next) => {
    if (!mountedRef.current || number <= appliedRef.current || !looksLikeStatus(next)) return;
    appliedRef.current = number;
    const scan = next.scan;
    if (scan?.state === 'running' && scan.total > 0) {
      const samples = samplesRef.current;
      const last = samples[samples.length - 1];
      // A new run (the total changed, or the count went back) starts the readings over.
      if (last && (last.total !== scan.total || scan.done < last.done)) samples.length = 0;
      const now = Date.now();
      samples.push({ at: now, done: scan.done, total: scan.total });
      while (samples.length > 1 && now - samples[0].at > WINDOW_MS) samples.shift();
      setSecondsLeft(estimateSecondsLeft(samples, scan.total));
    } else {
      samplesRef.current = [];
      setSecondsLeft(null);
    }
    setStatus(keepIfEqual(next));
    setLoadFailed(false);
  }, []);

  const reload = useCallback(async () => {
    startedRef.current += 1;
    const number = startedRef.current;
    const result = await requestJson('GET', '/people/status');
    if (!mountedRef.current) return;
    if (result.ok) applyStatus(number, result.data);
    else setLoadFailed(true);
  }, [applyStatus]);

  // One POST; a body that is a status replaces the status.
  const send = useCallback(async (path, body) => {
    setBusyCount((count) => count + 1);
    try {
      startedRef.current += 1;
      const number = startedRef.current;
      const result = await requestJson('POST', path, body);
      if (!result.ok) {
        // A refusal can still have changed something: a delete-all that a file in use stopped has turned the feature off
        await reload();
        return { ok: false, code: result.code, message: result.message };
      }
      applyStatus(number, result.data);
      return { ok: true };
    } finally {
      if (mountedRef.current) setBusyCount((count) => count - 1);
    }
  }, [applyStatus, reload]);

  useEffect(() => {
    if (active) reload();
  }, [active, reload]);

  const polling = active && isPeopleStatusLive(status);
  useEffect(() => {
    if (!polling) return undefined;
    let cancelled = false;
    let timer = null;
    // One read after another (never two at once); a hidden page waits.
    const tick = async () => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') await reload();
      if (!cancelled) timer = setTimeout(tick, POLL_INTERVAL_MS);
    };
    timer = setTimeout(tick, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [polling, reload]);

  const setEnabled = useCallback((on) => send('/people/enabled', { enabled: Boolean(on) }), [send]);
  const download = useCallback(() => send('/people/download'), [send]);
  const cancelDownload = useCallback(() => send('/people/download/cancel'), [send]);
  const scan = useCallback((retryFailed = false) => send('/people/scan', { retry_failed: Boolean(retryFailed) }), [send]);
  const deleteAll = useCallback(() => send('/people/delete-all', { confirm: true }), [send]);

  return {
    status,
    secondsLeft,
    loadFailed,
    isBusy: busyCount > 0,
    reload,
    setEnabled,
    download,
    cancelDownload,
    scan,
    deleteAll,
  };
};
