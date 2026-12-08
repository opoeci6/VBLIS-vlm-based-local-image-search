import { useCallback, useEffect, useRef, useState } from 'react';
import { requestJson } from '../utils/serverRequest';
import { keepIfEqual } from '../utils/jsonEqual';

// How often the status is read while a download or the tagging is under way.
export const POLL_INTERVAL_MS = 1500;
// The time left is shown only from a steady run: at least this many readings over at least this long, taken
// within the last WINDOW_MS (older readings are dropped, so a speed change is followed).
const MIN_SAMPLES = 4;
const MIN_SPAN_MS = 4000;
const WINDOW_MS = 30000;

const TAGGING_LIVE = new Set(['queued', 'running', 'paused']);

// True while the status can change by itself: a download runs, or the tagging is waiting, running or paused
// (a paused one can be resumed from the task list, and the section should notice).
export const isStatusLive = (status) => (
  status?.assets?.state === 'downloading' || TAGGING_LIVE.has(status?.tagging?.state)
);

// The seconds left, from the readings [{ at (ms), done }] of one run: null until the run is steady. Rounded so
// that the number does not jump at every reading (5 s steps below a minute, 10 s steps above).
export const estimateSecondsLeft = (samples, total) => {
  if (samples.length < MIN_SAMPLES || !(total > 0)) return null;
  const first = samples[0];
  const last = samples[samples.length - 1];
  const span = last.at - first.at;
  const gained = last.done - first.done;
  if (span < MIN_SPAN_MS || gained <= 0 || last.done >= total) return null;
  const seconds = ((total - last.done) * span) / gained / 1000;
  if (!Number.isFinite(seconds)) return null;
  const step = seconds < 60 ? 5 : 10;
  return Math.max(step, Math.round(seconds / step) * step);
};

const looksLikeStatus = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && ('assets' in value || 'enabled' in value);

// Settings, Models and GPU, "Anime characters": reads GET /characters/status and sends the changes.
//   status        the last answer (null until the first one arrives); keeps its identity while nothing changes
//   secondsLeft   the time left of the tagging, or null while it is unknown
//   loadFailed    the first read failed and there is nothing to show yet
//   isBusy        a change is being sent
//   every action  resolves to { ok: true } or { ok: false, code, message }
// Reads once when `active` becomes true, and every POLL_INTERVAL_MS only while `active` and a download or the
// tagging is under way. Every POST that answers with the new status uses it at once. An answer that arrives
// after an unmount, or one older than the last applied, is ignored.
export const useAnimeCharacters = ({ active = true } = {}) => {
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
    if (!mountedRef.current || number <= appliedRef.current || !looksLikeStatus(next)) return false;
    appliedRef.current = number;
    const tagging = next.tagging;
    if (tagging?.state === 'running' && tagging.total > 0) {
      const samples = samplesRef.current;
      const last = samples[samples.length - 1];
      // A new run (the total changed, or the count went back) starts the readings over.
      if (last && (last.total !== tagging.total || tagging.done < last.done)) samples.length = 0;
      const now = Date.now();
      samples.push({ at: now, done: tagging.done, total: tagging.total });
      while (samples.length > 1 && now - samples[0].at > WINDOW_MS) samples.shift();
      setSecondsLeft(estimateSecondsLeft(samples, tagging.total));
    } else {
      samplesRef.current = [];
      setSecondsLeft(null);
    }
    setStatus(keepIfEqual(next));
    setLoadFailed(false);
    return true;
  }, []);

  const reload = useCallback(async () => {
    startedRef.current += 1;
    const number = startedRef.current;
    const result = await requestJson('GET', '/characters/status');
    if (!mountedRef.current) return;
    if (result.ok) applyStatus(number, result.data);
    else setLoadFailed(true);
  }, [applyStatus]);

  const track = useCallback(async (action) => {
    setBusyCount((count) => count + 1);
    try {
      return await action();
    } finally {
      if (mountedRef.current) setBusyCount((count) => count - 1);
    }
  }, []);

  // One POST. A body that is a status replaces the status; otherwise (`reloadAfter`) the status is read again.
  const send = useCallback((method, path, body, { reloadAfter = false } = {}) => track(async () => {
    startedRef.current += 1;
    const number = startedRef.current;
    const result = await requestJson(method, path, body);
    if (!result.ok) return { ok: false, code: result.code, message: result.message };
    const applied = applyStatus(number, result.data);
    if (!applied && reloadAfter && mountedRef.current) await reload();
    return { ok: true };
  }), [track, applyStatus, reload]);

  useEffect(() => {
    if (active) reload();
  }, [active, reload]);

  const polling = active && isStatusLive(status);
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

  const setEnabled = useCallback((on) => send('POST', '/characters/enabled', { enabled: Boolean(on) }), [send]);
  const download = useCallback(() => send('POST', '/characters/download'), [send]);
  const cancelDownload = useCallback(() => send('POST', '/characters/download/cancel'), [send]);
  const removeFiles = useCallback(() => send('POST', '/characters/remove'), [send]);
  const tag = useCallback((retryFailed = false) => send('POST', '/characters/tag', { retry_failed: Boolean(retryFailed) }), [send]);
  const updateOwn = useCallback((id, changes) => send(
    'PATCH', `/characters/own/${encodeURIComponent(id)}`, changes, { reloadAfter: true }
  ), [send]);
  const deleteOwn = useCallback((id) => send(
    'POST', `/characters/own/${encodeURIComponent(id)}/delete`, undefined, { reloadAfter: true }
  ), [send]);
  const setNames = useCallback((id, names) => send(
    'POST', `/characters/${encodeURIComponent(id)}/names`, { names }, { reloadAfter: true }
  ), [send]);

  return {
    status,
    secondsLeft,
    loadFailed,
    isBusy: busyCount > 0,
    reload,
    setEnabled,
    download,
    cancelDownload,
    removeFiles,
    tag,
    updateOwn,
    deleteOwn,
    setNames,
  };
};
