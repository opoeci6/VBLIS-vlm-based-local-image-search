import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSession } from '../session/sessionContext';
import { getUpdatesApi } from '../utils/electron';
import { requestJson } from '../utils/serverRequest';
import { readJson, writeJson } from '../utils/storage';

// Checking GitHub for a newer VBLIS. Two transports behind one state:
//  - the Windows app: the main process checks, downloads, verifies and installs (window.electronAPI.updates);
//    this hook only shows its state and runs the schedule;
//  - a browser on a VBLIS server: its owner only; the server asks GitHub (GET /app/updates) because the page may
//    not talk to any other host.
// Anything else (a viewer, a plain page) gets a disabled hook: `enabled` is false and nothing is shown.
//
// State (the desktop shape): { version, kind, phase, latest, progress, error, checkedAt }
//  kind:  'installer' | 'portable' | 'dev' | 'dry-run' | 'server'
//  phase: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'installing' | 'error'
//  latest: null | { version, publishedAt, installerBytes, packsBytes, notes, url? }
//    notes: the release notes as Markdown (untrusted text from GitHub) or null; url: the release page, server only
//  error: null | { code }
// An installed build stops at 'available' until the user chooses Update (download()). A failed download goes back to
// 'available' with an error, so Update stays there for another try; cancel() ends there too, without an error.
// While 'checking', `latest` may still hold the update that was known before.

export const SCHEDULE_STORAGE_KEY = 'vblis.updates.schedule';
export const LAST_CHECK_STORAGE_KEY = 'vblis.updates.lastCheck';
export const NOTIFIED_STORAGE_KEY = 'vblis.updates.notified';

// 'ask' (also what a missing value means) shows the one-time question; 'never' stops all automatic checks.
export const SCHEDULES = ['ask', 'never', 'start', 'daily', 'weekly'];

const AUTOMATIC_SCHEDULES = ['start', 'daily', 'weekly'];
const HOUR_MS = 60 * 60 * 1000;
const INTERVAL_MS = { daily: 24 * HOUR_MS, weekly: 7 * 24 * HOUR_MS };
const BUSY_PHASES = ['checking', 'downloading', 'installing'];
const RELEASE_PAGE_PREFIX = 'https://github.com/';

export const DISABLED_STATE = Object.freeze({
  version: '', kind: null, phase: 'idle', latest: null, progress: null, error: null, checkedAt: null
});

// An update is there for the user: found, on its way, or ready. A failed step that still knows the release counts too,
// and so does a re-check of a known update (the dot on the gear must not flicker while it runs).
export const hasUpdateAvailable = (state) => (
  ['available', 'downloading', 'ready'].includes(state.phase)
  || Boolean(state.latest && (state.error || state.phase === 'checking'))
);

const readSchedule = () => {
  const stored = readJson(SCHEDULE_STORAGE_KEY, 'ask');
  return SCHEDULES.includes(stored) ? stored : 'ask';
};

const readLastCheck = () => {
  const stored = readJson(LAST_CHECK_STORAGE_KEY, 0);
  return Number.isFinite(stored) ? stored : 0;
};

const toErrorCode = (error) => {
  if (typeof error === 'string' && error) return error;
  if (typeof error?.code === 'string' && error.code) return error.code;
  return null;
};

// The answer of GET /app/updates in the desktop shape.
export const mapServerState = (data) => {
  const latest = data?.latest?.version
    ? {
      version: data.latest.version,
      publishedAt: data.latest.published_at ?? null,
      installerBytes: null,
      packsBytes: null,
      notes: typeof data.latest.notes === 'string' ? data.latest.notes : null,
      url: typeof data.latest.url === 'string' ? data.latest.url : null
    }
    : null;
  const code = toErrorCode(data?.error);
  let phase = 'idle';
  if (latest) phase = 'available';
  else if (code) phase = 'error';
  return {
    version: typeof data?.version === 'string' ? data.version : '',
    kind: 'server',
    phase,
    latest,
    progress: null,
    error: code ? { code } : null,
    checkedAt: data?.checked_at ?? null
  };
};

const serverTransport = {
  kind: 'server',
  async load() {
    const result = await requestJson('GET', '/app/updates');
    return result.ok && result.data ? mapServerState(result.data) : null;
  },
  async check() {
    const result = await requestJson('GET', '/app/updates?check=1');
    return result.ok && result.data ? mapServerState(result.data) : { failed: true };
  }
};

const desktopTransport = (api) => ({
  kind: 'desktop',
  api,
  load: () => api.getState(),
  check: () => api.check()
});

// `updates` is { enabled, state, schedule, setSchedule, check, install, download, cancel, openReleasePage }.
// Call it once, in App (which adds showNotes for the release notes window).
export const useAppUpdates = () => {
  const { mode, isOwner } = useSession();
  const desktopApi = getUpdatesApi();
  const serverEnabled = !desktopApi && mode === 'network' && Boolean(isOwner);

  const transport = useMemo(() => {
    if (desktopApi) return desktopTransport(desktopApi);
    return serverEnabled ? serverTransport : null;
  }, [desktopApi, serverEnabled]);

  const [state, setState] = useState(DISABLED_STATE);
  const [schedule, setScheduleState] = useState(readSchedule);
  const stateRef = useRef(state);
  stateRef.current = state;

  // The first state, then (desktop) every state the main process pushes.
  useEffect(() => {
    if (!transport) {
      setState(DISABLED_STATE);
      return undefined;
    }
    let cancelled = false;
    let pushed = false;
    let unsubscribe = null;
    if (transport.kind === 'desktop') {
      unsubscribe = transport.api.onState((next) => {
        if (cancelled || !next) return;
        pushed = true;
        setState(next);
      });
    }
    Promise.resolve()
      .then(() => transport.load())
      .then((first) => {
        // A pushed state is newer than the answer of the first read.
        if (!cancelled && !pushed && first) setState(first);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [transport]);

  // Every check, scheduled or asked for, counts: the time is stored before anything is awaited.
  const check = useCallback(async () => {
    if (!transport) return;
    writeJson(LAST_CHECK_STORAGE_KEY, Date.now());
    if (transport.kind === 'server') {
      setState((prev) => ({ ...prev, phase: 'checking' }));
      const next = await transport.check();
      // The server itself could not be asked: say GitHub's answer is unavailable, keep what was known.
      setState((prev) => (next.failed ? { ...prev, phase: prev.latest ? 'available' : 'error', error: { code: 'unavailable' } } : next));
      return;
    }
    try {
      await transport.check();
    } catch {
      // The main process reports a failed check through its state.
    }
  }, [transport]);

  const install = useCallback(async () => {
    if (transport?.kind !== 'desktop') return;
    try {
      await transport.api.install();
    } catch {
      // The main process reports a failed install through its state.
    }
  }, [transport]);

  // Update and Cancel of the installed app. A bridge from an older build may not have them.
  const download = useCallback(async () => {
    if (transport?.kind !== 'desktop' || typeof transport.api.download !== 'function') return;
    try {
      await transport.api.download();
    } catch {
      // The main process reports a failed download through its state.
    }
  }, [transport]);

  const cancel = useCallback(async () => {
    if (transport?.kind !== 'desktop' || typeof transport.api.cancel !== 'function') return;
    try {
      await transport.api.cancel();
    } catch {
      // The state tells what became of the download.
    }
  }, [transport]);

  const openReleasePage = useCallback(async () => {
    if (!transport) return;
    if (transport.kind === 'desktop') {
      try {
        await transport.api.openReleasePage();
      } catch {
        // Nothing to open.
      }
      return;
    }
    const url = stateRef.current.latest?.url;
    if (typeof url === 'string' && url.startsWith(RELEASE_PAGE_PREFIX)) window.open(url, '_blank', 'noopener,noreferrer');
  }, [transport]);

  const setSchedule = useCallback((value) => {
    if (!SCHEDULES.includes(value)) return;
    writeJson(SCHEDULE_STORAGE_KEY, value);
    setScheduleState(value);
  }, []);

  // The schedule. 'start' checks once per app start (this mount); 'daily' and 'weekly' check when the last check is
  // old enough, at the start and then once an hour while the app stays open. 'ask' and 'never' never check.
  const startCheckedRef = useRef(false);
  useEffect(() => {
    if (!transport || !AUTOMATIC_SCHEDULES.includes(schedule)) return undefined;
    const runIfDue = () => {
      if (BUSY_PHASES.includes(stateRef.current.phase)) return;
      if (schedule === 'start') {
        if (startCheckedRef.current) return;
      } else if (Date.now() - readLastCheck() < INTERVAL_MS[schedule]) {
        return;
      }
      startCheckedRef.current = true;
      check();
    };
    runIfDue();
    if (schedule === 'start') return undefined;
    const timer = setInterval(runIfDue, HOUR_MS);
    return () => clearInterval(timer);
  }, [transport, schedule, check]);

  return useMemo(() => ({
    enabled: transport !== null,
    state,
    schedule,
    setSchedule,
    check,
    install,
    download,
    cancel,
    openReleasePage
  }), [transport, state, schedule, setSchedule, check, install, download, cancel, openReleasePage]);
};
