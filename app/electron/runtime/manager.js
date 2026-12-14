// The runtime manager: one object that knows whether the Python packs are installed, downloads and
// installs them, starts and supervises the backend, and tells the window through a state object
// (schema 1, see getState). The window never supplies a path or an address.
//
// Phases: checking -> needs-setup | running; downloading -> extracting -> running; backend-exited; error.
// A variant switch while the app runs (switchVariant) also goes through downloading/extracting, but
// `variant` is then the installed variant and `backendRunning` is true: the app stays usable.
//
// `switching` is {variant, restart} while a job replaces an engine that was running when the job began: from
// the moment the old backend is stopped until the new one accepts connections (or exits, or 90 s passed).
// `variant` is the engine that starts, `restart` is true when it is the same variant as before (repair,
// restart). The window covers the app with a "switching" screen meanwhile. It is null otherwise, and always
// on the first install and on a normal start (no engine was running).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn as nodeSpawn } from 'node:child_process';
import { RuntimeError, fromFsError, throwIfAborted } from './errors.js';
import {
  hasVariant,
  missingPacks,
  packsParts,
  referencedPackDirs,
  variantNames,
  variantPacks,
  variantSizes,
} from './manifest.js';
import { downloadsDir, logsDir, runtimeDir as runtimeDirOf, packDirName } from './paths.js';
import { probeHardware } from './detect.js';
import { checkFreeSpace, deleteDownloads, downloadPart, remainingDownloadBytes, createSpeedMeter, removeDownloadsFolder } from './download.js';
import {
  cleanupLeftovers,
  extractPack,
  listUnusedPacks,
  matchLocalFiles,
  quickCheck,
  readCurrent,
  scanInstalled,
  trashPacks,
  verifyPack,
  writeCurrent,
} from './install.js';
import { EXIT_APP_CONTROL, EXIT_PACK_INVALID, buildBackendEnv, createBackend, runtimeLaunchSpec } from './backend.js';
import { smartAppControlState, windowsStartReason } from './appControl.js';
import { effectiveBaseUrl, parseSourceChoice, readRuntimeSettings, writeRuntimeSettings } from './source.js';
import { directorySize, freeBytes, pathExists } from './fsutil.js';

const DETECT_TIMEOUT_MS = 8000;
const SWITCH_WAIT_MS = 90_000; // how long a new backend may take to accept connections before the switch screen goes
const SWITCH_POLL_MS = 250;

const withTimeout = (promise, ms) => {
  let timer;
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); })]).finally(() => clearTimeout(timer));
};

/**
 * options:
 *   config            from resolveRuntimeConfig ({manifest, error, pythonPath, apiDir, webDir, dataDir})
 *   apiToken          the backend's API token
 *   settingsFile      <userData>\runtime-settings.json
 *   fetch             net.fetch in the app
 *   pickFiles()       opens the file dialog, resolves paths or null
 *   getGPUInfo()      app.getGPUInfo('complete')
 *   waitPortFree()    resolves when the backend's port is free again
 *   isPortOpen()      resolves true when the backend's port accepts a connection (one probe, no waiting)
 *   everything else is for tests (spawn, execFile, statfs, sleep, intervals, switchWaitMs, switchPollMs)
 */
export function createRuntimeManager(options) {
  const {
    config,
    apiToken,
    settingsFile,
    env = process.env,
    fetch: fetchFn,
    spawn = nodeSpawn,
    execFile,
    pickFiles = async () => null,
    getGPUInfo = async () => null,
    waitPortFree = async () => true,
    isPortOpen = async () => true,
    switchWaitMs = SWITCH_WAIT_MS,
    switchPollMs = SWITCH_POLL_MS,
    release = os.release(),
    statfs,
    cleanupDelayMs = 10_000,
    stateIntervalMs = 250,
    stallMs,
    backoffMs,
    progressIntervalMs,
    sleep,
    startReason = windowsStartReason, // why Windows refused to start the bundled Python (tests replace it)
    getSmartAppControl = () => smartAppControlState({ execFile }), // 'on' | 'off' | 'evaluation' | null
    console: logger = console,
  } = options;

  const manifest = config.manifest;
  const dataDir = config.dataDir;
  const runtimeDir = dataDir ? runtimeDirOf(dataDir) : null;
  const downloads = dataDir ? downloadsDir(dataDir) : null;
  const extractScript = path.join(config.apiDir ?? '', 'runtime_extract.py');

  const fallbackVariant = () => (manifest ? (hasVariant(manifest, 'cpu') ? 'cpu' : variantNames(manifest)[0]) : null);

  const s = {
    phase: 'checking',
    variant: null,
    target: null,
    recommended: { variant: fallbackVariant(), reason: 'pending', gpus: [] },
    progress: null,
    error: null,
    exit: null,
    missingParts: null,
    backendRunning: false,
    switching: null,
    exitDetail: null,
    installedKeys: new Set(),
    installedPacksBytes: 0,
    diskFreeBytes: null,
    source: settingsFile ? readRuntimeSettings(settingsFile).packsSource : { kind: 'github', url: null },
  };

  let job = null; // {name, abort, promise}
  let dialogOpen = false;
  let lastAction = null;
  let shuttingDown = false;
  let shutdownCount = 0; // how often shutdown() ran: resumeAfterStop() gives up when it runs again meanwhile
  let cleanupTimer = null;
  let emitTimer = null;
  let lastEmit = 0;
  let detectPromise = null;
  const subscribers = new Set();
  let localParts = new Map(); // part name -> {path, size, mtimeMs}, from "use files I already have"

  const baseUrl = () => effectiveBaseUrl({ env, source: s.source, manifestBaseUrl: manifest?.baseUrl ?? '' });
  const partUrl = (part) => `${baseUrl()}${part.name}`;

  // ---- state ----------------------------------------------------------------------------

  function getState() {
    const variants = {};
    if (manifest) for (const name of variantNames(manifest)) variants[name] = variantSizes(manifest, name, s.installedKeys);
    return {
      schema: 1,
      phase: s.phase,
      variant: s.variant,
      target: s.target,
      recommended: s.recommended,
      variants,
      progress: s.progress,
      error: s.error,
      exit: s.exit,
      missingParts: s.missingParts,
      downloadSource: { kind: s.source.kind, url: s.source.url ?? null, baseUrl: baseUrl() },
      releasePage: manifest?.releasePage ?? '',
      diskFreeBytes: s.diskFreeBytes,
      installedPacksBytes: s.installedPacksBytes,
      backendRunning: s.backendRunning,
      switching: s.switching,
    };
  }

  function send() {
    clearTimeout(emitTimer);
    emitTimer = null;
    lastEmit = Date.now();
    const state = getState();
    for (const callback of [...subscribers]) {
      try {
        callback(state);
      } catch (error) {
        logger.warn?.('[Runtime] A state listener failed:', error);
      }
    }
  }

  // Progress updates are throttled (the last one is always sent); everything else goes out at once
  function emit({ throttle = false } = {}) {
    if (!throttle) return send();
    const wait = stateIntervalMs - (Date.now() - lastEmit);
    if (wait <= 0) return send();
    if (!emitTimer) {
      emitTimer = setTimeout(send, wait);
      emitTimer.unref?.();
    }
    return undefined;
  }

  function setProgress(patch, { throttle = true } = {}) {
    s.progress = patch ? { ...(s.progress ?? {}), ...patch } : null;
    emit({ throttle });
  }

  // Errors that Smart App Control can cause: the screen says more when it is on (it cannot be allowed per app)
  const APP_CONTROL_CODES = new Set(['python_blocked', 'app_control_blocked']);

  const setError = (code, detail) => {
    const error = { code, detail: detail ?? '' };
    s.error = error;
    if (APP_CONTROL_CODES.has(code)) {
      Promise.resolve()
        .then(getSmartAppControl)
        .then((state) => {
          if (!state || shuttingDown || s.error !== error) return;
          s.error = { ...error, smartAppControl: state };
          emit();
        })
        .catch(() => {});
    }
  };

  async function refreshInstalled() {
    if (!manifest || !runtimeDir) return;
    const scan = await scanInstalled(runtimeDir, manifest);
    s.installedKeys = scan.keys;
    // partial downloads left by a cancelled or failed job take space too
    s.installedPacksBytes = scan.bytes + (await directorySize(downloads));
    s.diskFreeBytes = await freeBytes(runtimeDir, statfs);
  }

  // ---- hardware ---------------------------------------------------------------------------

  async function detect() {
    try {
      const result = await probeHardware({ getGPUInfo, release, env, execFile });
      const variant = hasVariant(manifest, result.variant) ? result.variant : fallbackVariant();
      s.recommended = { variant, reason: result.reason, gpus: result.gpus };
    } catch (error) {
      logger.warn?.('[Runtime] Hardware detection failed:', error);
      s.recommended = { variant: fallbackVariant(), reason: 'no_gpu', gpus: [] };
    }
    emit();
  }

  // ---- backend ----------------------------------------------------------------------------

  const backend = createBackend({
    spawn,
    logDir: dataDir ? logsDir(dataDir) : null,
    console: logger,
    onExit: handleBackendExit,
    startReason,
  });

  function handleBackendExit(info) {
    if (shuttingDown) return;
    s.backendRunning = false;
    s.exit = { code: info.code, logTail: info.logTail };
    s.exitDetail = info;
    if (job) {
      // a variant switch is under way: the next start replaces this one, so just record it
      emit();
      return;
    }
    markBackendExited();
    emit();
  }

  function markBackendExited() {
    const info = s.exitDetail ?? { code: s.exit?.code ?? null };
    s.phase = 'backend-exited';
    s.progress = null;
    if (info.code === EXIT_APP_CONTROL) {
      setError('app_control_blocked', 'Windows blocked a file of the AI engine (an application control policy).');
    } else if (info.errorCode) {
      setError(info.errorCode, info.error);
    } else if (info.code === EXIT_PACK_INVALID) {
      setError('pack_invalid', 'A runtime pack is missing or does not match. Repair can fetch it again.');
    } else {
      setError('backend_exited', info.error ?? `The backend exited with code ${info.code}${info.signal ? ` (${info.signal})` : ''}.`);
    }
  }

  function startBackend(variant) {
    if (shuttingDown) return; // the app is quitting: a backend started now would outlive it
    const info = manifest.variants[variant];
    const packs = variantPacks(manifest, variant).map((pack) => ({ dir: pack.key }));
    const spec = runtimeLaunchSpec({
      python: config.pythonPath,
      apiDir: config.apiDir,
      runtimeDir,
      packs,
      engine: info.engine,
      variant,
      env: buildBackendEnv({ baseEnv: env, token: apiToken, dataDir, webDir: config.webDir }),
    });
    s.variant = variant;
    s.target = null;
    s.phase = 'running';
    s.progress = null;
    s.error = null;
    s.exit = null;
    s.exitDetail = null;
    s.missingParts = null;
    s.backendRunning = true;
    backend.start(spec);
    emit();
  }

  async function stopBackend() {
    await backend.stop();
    s.backendRunning = false;
    await waitPortFree();
  }

  // Ends as soon as the new backend accepts connections, it exited again, the app is quitting, or
  // `switchWaitMs` passed (a slow start must not keep the window covered for ever)
  async function waitBackendOpen() {
    const deadline = Date.now() + switchWaitMs;
    while (s.backendRunning && !shuttingDown) {
      const open = await Promise.resolve().then(isPortOpen).catch(() => false);
      if (open || !s.backendRunning || shuttingDown || Date.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, switchPollMs));
    }
  }

  // The part of a job that stops the running backend and starts the next one (`replace`). When an engine was running
  // as the job began, `state.switching` tells the window for the whole time, until the new engine answers.
  // On a first install or a start from a stopped backend there is nothing to say, and `replace` just runs.
  async function replacingBackend(variant, replace) {
    if (!job?.hadEngine) return replace();
    s.switching = { variant, restart: variant === s.variant };
    emit();
    try {
      await replace();
      await waitBackendOpen();
    } finally {
      // an error or a backend that exited again: the job's own end sends the state that follows
      s.switching = null;
    }
    if (s.backendRunning) emit();
    return undefined;
  }

  // After the backend started: remove packs no variant of this manifest uses (older app versions)
  function scheduleCleanup() {
    if (shuttingDown) return;
    clearTimeout(cleanupTimer);
    cleanupTimer = setTimeout(async () => {
      if (shuttingDown || job || !backend.isRunning()) return;
      try {
        const keep = referencedPackDirs(manifest);
        for (const pack of variantPacks(manifest, s.variant)) keep.add(pack.key);
        const unused = await listUnusedPacks(runtimeDir, keep);
        if (unused.length > 0) {
          await trashPacks(runtimeDir, unused, { sleep });
          await refreshInstalled();
          emit();
        }
      } catch (error) {
        logger.warn?.('[Runtime] Clean-up failed:', error);
      }
    }, cleanupDelayMs);
    cleanupTimer.unref?.();
  }

  // ---- jobs -------------------------------------------------------------------------------

  // Runs one long operation; commands that arrive meanwhile are ignored (cancel excepted)
  function startJob(name, fn) {
    const abort = new AbortController();
    const switching = s.backendRunning && s.phase === 'running';
    // hadEngine: the job replaces a running engine (see replacingBackend)
    const current = { name, abort, promise: null, hadEngine: s.backendRunning };
    job = current;
    current.promise = (async () => {
      try {
        await fn(abort.signal);
      } catch (error) {
        await failJob(error, switching);
      } finally {
        if (job === current) job = null;
        // the backend died while the job was busy (a quick exit right after the start)
        if (s.phase === 'running' && !s.backendRunning && s.exit) markBackendExited();
        emit();
      }
    })();
    return current.promise;
  }

  async function failJob(error, switching) {
    const problem = error instanceof RuntimeError ? error : fromFsError(error);
    if (!(error instanceof RuntimeError)) logger.error?.('[Runtime] Unexpected error:', error);
    s.progress = null;
    s.missingParts = null;
    const keepTarget = s.target;
    s.target = null;
    try {
      await refreshInstalled();
    } catch {
      // keep the old numbers
    }
    if (problem.code === 'cancelled') {
      s.error = null;
      if (s.backendRunning) {
        s.phase = 'running';
      } else if (s.variant) {
        // a repair was cancelled after the backend had been stopped
        s.phase = 'backend-exited';
        s.exit = s.exit ?? { code: null, logTail: backend.logTail() };
        setError('backend_exited', 'The backend is stopped.');
      } else {
        s.phase = 'needs-setup';
      }
      return;
    }
    logger.warn?.(`[Runtime] ${problem.code}: ${problem.detail}`);
    setError(problem.code, problem.detail);
    // While the app runs on its current variant a failed switch must not take the window away
    s.phase = switching && s.backendRunning ? 'running' : 'error';
    if (s.phase === 'error') s.target = keepTarget; // the screen says what failed, and Retry repeats it
  }

  // ---- installing -------------------------------------------------------------------------

  // A picked file that is gone, or is not what it was when it was picked, is forgotten: the install
  // then downloads that part (the extractor still checks the SHA-256 of whatever is left)
  async function pruneLocalParts() {
    for (const [name, entry] of [...localParts]) {
      try {
        const stats = await fs.promises.stat(entry.path);
        // a time stamp copied through a Date or a backup tool loses the finer part: allow 2 ms
        if (!stats.isFile() || stats.size !== entry.size || Math.abs(stats.mtimeMs - entry.mtimeMs) > 2) localParts.delete(name);
      } catch {
        localParts.delete(name);
      }
    }
  }

  // Makes sure every pack of `variant` is installed: downloads what is missing (unless
  // allowDownload is false), extracts it, deletes the downloads. `force` = pack keys to install again.
  // Returns {complete, missing: [{name, size}]}.
  async function provision({ variant, signal, force = new Set(), allowDownload = true }) {
    await refreshInstalled();
    await pruneLocalParts();
    const packs = variantPacks(manifest, variant).filter((pack) => !s.installedKeys.has(pack.key) || force.has(pack.key));
    if (packs.length === 0) return { complete: true, missing: [] };

    // Where each part comes from: a file the user chose, a complete download, or the network
    const sources = new Map();
    const toDownload = [];
    for (const part of packsParts(packs)) {
      const chosen = localParts.get(part.name);
      if (chosen) {
        sources.set(part.name, chosen.path);
        continue;
      }
      const done = path.join(downloads, part.name);
      let size = null;
      try {
        size = (await fs.promises.stat(done)).size;
      } catch {
        // not there
      }
      if (size === part.size && !allowDownload) sources.set(part.name, done);
      else toDownload.push(part);
    }

    const completePacks = allowDownload ? packs : packs.filter((pack) => pack.parts.every((part) => sources.has(part.name)));
    const missing = allowDownload
      ? []
      : packs.filter((pack) => !completePacks.includes(pack)).flatMap((pack) => pack.parts.filter((part) => !sources.has(part.name)).map(({ name, size }) => ({ name, size })));

    const needDownload = allowDownload ? toDownload : [];
    const downloadBytes = needDownload.length ? await remainingDownloadBytes(downloads, needDownload) : 0;
    await checkFreeSpace({
      dir: runtimeDir,
      downloadBytes,
      unpackedBytes: completePacks.reduce((sum, pack) => sum + pack.unpackedBytes, 0),
      statfs,
    });
    throwIfAborted(signal);

    // download
    if (needDownload.length > 0) {
      s.phase = 'downloading';
      const total = needDownload.reduce((sum, part) => sum + part.size, 0);
      let finished = 0;
      setProgress({ bytesDone: 0, bytesTotal: total, speedBps: 0, etaSeconds: null, step: 'download', packKind: needDownload[0].packKind }, { throttle: false });
      for (const part of needDownload) {
        const file = await downloadPart({
          part,
          url: partUrl(part),
          dir: downloads,
          fetch: fetchFn,
          signal,
          stallMs,
          backoffMs,
          progressIntervalMs,
          sleep,
          onProgress: ({ bytesDone, speedBps }) => {
            const done = finished + bytesDone;
            setProgress({
              bytesDone: done,
              bytesTotal: total,
              speedBps,
              etaSeconds: speedBps > 0 ? Math.ceil((total - done) / speedBps) : null,
              step: 'download',
              packKind: part.packKind,
            });
          },
        });
        sources.set(part.name, file);
        finished += part.size;
      }
    }

    // extract
    if (completePacks.length > 0) {
      s.phase = 'extracting';
      const total = completePacks.reduce((sum, pack) => sum + pack.unpackedBytes, 0);
      const meter = createSpeedMeter();
      let finishedBytes = 0;
      setProgress({ bytesDone: 0, bytesTotal: total, speedBps: 0, etaSeconds: null, step: 'extract', packKind: completePacks[0].kind }, { throttle: false });
      for (const pack of completePacks) {
        try {
          await extractPack({
            spawn,
            python: config.pythonPath,
            script: extractScript,
            runtimeDir,
            pack,
            partPaths: pack.parts.map((part) => sources.get(part.name)),
            signal,
            sleep,
            startReason,
            onProgress: ({ bytes }) => {
              const done = finishedBytes + Math.min(bytes, pack.unpackedBytes);
              meter.sample(done);
              const speedBps = meter.speed();
              setProgress({ bytesDone: done, bytesTotal: total, speedBps, etaSeconds: meter.eta(total - done), step: 'extract', packKind: pack.kind });
            },
          });
        } catch (error) {
          if (error?.code === 'hash_mismatch') {
            // Some part is not what the manifest says. Forget the picked files of this pack and delete what
            // this app downloaded (never the user's own files), so the next try downloads them again.
            for (const part of pack.parts) localParts.delete(part.name);
            await deleteDownloads(downloads, pack.parts);
          }
          throw error;
        }
        finishedBytes += pack.unpackedBytes;
        // Parts this app downloaded are not needed any more; files the user chose are theirs
        await deleteDownloads(downloads, pack.parts.filter((part) => path.dirname(sources.get(part.name)) === downloads));
      }
    }
    await refreshInstalled();
    return { complete: missing.length === 0, missing };
  }

  // Everything is installed: write current.json and (re)start the backend on it
  async function activate(variant) {
    await replacingBackend(variant, async () => {
      await stopBackend();
      await writeCurrent(runtimeDir, manifest, variant);
      localParts = new Map();
      await removeDownloadsFolder(downloads).catch(() => {});
      await refreshInstalled();
      startBackend(variant);
    });
    scheduleCleanup();
  }

  function assertVariant(variant) {
    if (!hasVariant(manifest, variant)) throw new Error('Unknown variant.');
  }

  function installFlow(variant, { force } = {}) {
    return async (signal) => {
      s.target = variant;
      s.error = null;
      s.missingParts = null;
      emit();
      await provision({ variant, signal, force });
      await activate(variant);
    };
  }

  // "Use files I already have": hash the picked files, then extract what is complete
  function localFlow(chosen, files) {
    return async (signal) => {
      s.target = chosen;
      s.error = null;
      s.missingParts = null;
      const switching = s.backendRunning;
      await refreshInstalled();
      const needed = packsParts(missingPacks(manifest, chosen, s.installedKeys));

      s.phase = 'extracting';
      setProgress({ bytesDone: 0, bytesTotal: needed.reduce((sum, part) => sum + part.size, 0), speedBps: 0, etaSeconds: null, step: 'extract', packKind: needed[0]?.packKind ?? null }, { throttle: false });
      const matched = await matchLocalFiles({
        files,
        parts: needed,
        signal,
        onBytes: (done, total) => setProgress({ bytesDone: done, bytesTotal: total }),
      });
      // earlier picks are kept (provision forgets the ones that changed)
      for (const [name, entry] of matched) localParts.set(name, entry);

      const result = await provision({ variant: chosen, signal, allowDownload: false });
      if (result.complete) {
        await activate(chosen);
        return;
      }
      s.progress = null;
      s.missingParts = result.missing;
      s.phase = switching ? 'running' : 'needs-setup';
      emit();
    };
  }

  // Repair: verify every pack of the installed variant; install the damaged or missing ones again
  function repairFlow() {
    return async (signal) => {
      const current = await readCurrent(runtimeDir);
      const variant = [s.variant, current?.variant].find((name) => hasVariant(manifest, name)) ?? null;
      if (!variant) {
        // nothing was ever installed: this is a setup
        s.phase = 'needs-setup';
        return;
      }
      s.target = variant;
      s.error = null;
      s.exit = null;
      await stopBackend();
      s.phase = 'extracting';
      const damaged = new Set();
      const packs = variantPacks(manifest, variant);
      const total = packs.reduce((sum, pack) => sum + pack.unpackedBytes, 0);
      let finishedBytes = 0;
      for (const pack of packs) {
        throwIfAborted(signal);
        setProgress({ bytesDone: finishedBytes, bytesTotal: total, speedBps: 0, etaSeconds: null, step: 'extract', packKind: pack.kind }, { throttle: false });
        const packDir = path.join(runtimeDir, packDirName(pack.kind, pack.id));
        // A pack that is not there is damaged. A check that could not run says nothing about the pack:
        // verifyPack throws then (io_error, or python_blocked / python_missing when Python can't start), and the
        // job fails instead of downloading gigabytes again.
        let ok = false;
        if (await pathExists(packDir)) {
          const report = await verifyPack({
            spawn,
            python: config.pythonPath,
            script: extractScript,
            packDir,
            pack,
            signal,
            startReason,
            onProgress: ({ bytes }) => setProgress({ bytesDone: finishedBytes + Math.min(bytes, pack.unpackedBytes) }),
          });
          ok = report.ok;
        }
        if (!ok) damaged.add(pack.key);
        finishedBytes += pack.unpackedBytes;
      }
      await provision({ variant, signal, force: damaged });
      await activate(variant);
    };
  }

  // ---- commands -----------------------------------------------------------------------------

  // True while a command must be ignored: a job runs, the file dialog is open, the first check is not
  // done, or there is nothing to manage (no manifest, or the runtime flow can not even begin)
  const busy = () => job !== null || dialogOpen || s.phase === 'checking' || !manifest || !!config.error || !runtimeDir;

  const api = {
    getState,

    subscribe(callback) {
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    },

    whenIdle: async () => {
      await job?.promise;
    },

    // First start: quick check, then the backend or the setup screen
    async start() {
      emit();
      if (config.error || !manifest) {
        setError(config.error?.code ?? 'no_manifest', config.error?.detail ?? 'There is no runtime manifest.');
        s.phase = 'error';
        emit();
        return;
      }
      if (!dataDir || !config.pythonPath || !config.apiDir) {
        setError('io_error', 'The runtime folder or the bundled Python is not configured.');
        s.phase = 'error';
        emit();
        return;
      }
      if (!fs.existsSync(config.pythonPath)) {
        setError('python_missing', `The bundled Python is missing: ${config.pythonPath}`);
        s.phase = 'error';
        emit();
        return;
      }
      detectPromise = detect();
      try {
        await cleanupLeftovers(runtimeDir);
        await refreshInstalled();
        const check = await quickCheck(runtimeDir, manifest);
        if (check.ok) {
          startBackend(check.variant);
          scheduleCleanup();
          return;
        }
        logger.log?.(`[Runtime] Setup needed: ${check.reason}`);
        await withTimeout(detectPromise, DETECT_TIMEOUT_MS);
        s.phase = 'needs-setup';
        s.target = null;
        s.error = null;
        emit();
      } catch (error) {
        const problem = fromFsError(error);
        setError(problem.code, problem.detail);
        s.phase = 'error';
        emit();
      }
    },

    // Install (setup screen) or switch (Settings, the backend keeps running meanwhile)
    async install(variant) {
      assertVariant(variant);
      if (busy()) return getState();
      if (s.backendRunning && s.variant === variant) return getState();
      lastAction = { type: 'install', variant };
      startJob('install', installFlow(variant));
      return getState();
    },

    async switchVariant(variant) {
      return api.install(variant);
    },

    cancel() {
      job?.abort.abort();
      return getState();
    },

    // The same thing again, whatever failed
    async retry() {
      if (job) return getState();
      if (s.phase === 'backend-exited') return api.restartBackend();
      if (lastAction?.type === 'install') return api.install(lastAction.variant);
      if (lastAction?.type === 'repair') return api.repair();
      if (lastAction?.type === 'local') return api.useLocalFiles(lastAction.variant);
      if (s.phase === 'error' && !s.backendRunning && manifest && !config.error) {
        s.phase = 'checking';
        s.error = null;
        emit();
        await api.start();
      }
      return getState();
    },

    // Files the user already has: matched to the needed parts by SHA-256
    async useLocalFiles(variant) {
      const chosen = variant ?? s.target ?? lastAction?.variant ?? s.recommended.variant;
      assertVariant(chosen);
      if (busy()) return getState();
      dialogOpen = true;
      try {
        const files = await pickFiles();
        if (!Array.isArray(files) || files.length === 0) return getState();
        lastAction = { type: 'local', variant: chosen };
        // The job is claimed before dialogOpen is cleared, so no other command can slip in between
        startJob('local', localFlow(chosen, files));
      } finally {
        dialogOpen = false;
      }
      return getState();
    },

    // Checks every pack of the installed variant and installs the damaged or missing ones again
    async repair() {
      if (busy()) return getState();
      lastAction = { type: 'repair' };
      startJob('repair', repairFlow());
      return getState();
    },

    // Removes the pack folders the running variant does not use, and the leftovers of cancelled
    // downloads. Short, so the call waits for it (the page says "Done" when it returns); a failure arrives
    // in state.error like the other jobs.
    async removeUnused() {
      if (busy() || !s.variant) return getState();
      await startJob('removeUnused', async () => {
        const keep = new Set(variantPacks(manifest, s.variant).map((pack) => pack.key));
        const unused = await listUnusedPacks(runtimeDir, keep);
        await trashPacks(runtimeDir, unused, { sleep });
        await removeDownloadsFolder(downloads);
        localParts = new Map();
        await refreshInstalled();
      });
      return getState();
    },

    // Only from a running or a stopped backend (not from the setup or an error screen, where the packs
    // may be missing). The job is claimed at once; the variant is read inside it.
    async restartBackend() {
      if (busy() || (s.phase !== 'running' && s.phase !== 'backend-exited')) return getState();
      startJob('restart', async () => {
        const current = await readCurrent(runtimeDir);
        const variant = [s.variant, current?.variant].find((name) => hasVariant(manifest, name)) ?? null;
        if (!variant) return;
        await replacingBackend(variant, async () => {
          await stopBackend();
          startBackend(variant);
        });
      });
      return getState();
    },

    // The links of the parts still needed for `variant` (current download source), one per line
    copyLinks(variant) {
      const chosen = variant ?? s.target ?? s.recommended.variant;
      assertVariant(chosen);
      const parts = packsParts(missingPacks(manifest, chosen, s.installedKeys));
      return parts.map(partUrl);
    },

    getDownloadSource() {
      return getState().downloadSource;
    },

    // choice: {kind: 'github'} | {kind: 'custom', url}. Throws SourceError for a bad address.
    setDownloadSource(choice) {
      const source = parseSourceChoice(choice);
      if (settingsFile && !writeRuntimeSettings(settingsFile, { packsSource: source })) {
        throw new RuntimeError('io_error', 'The download source could not be saved.');
      }
      s.source = source;
      emit();
      return getState().downloadSource;
    },

    // For quitting: stop what runs, no waiting
    shutdown() {
      shuttingDown = true;
      shutdownCount += 1;
      clearTimeout(cleanupTimer);
      clearTimeout(emitTimer);
      job?.abort.abort();
      backend.killNow();
    },

    // For the updater: shutdown(), then wait until the backend process has really exited (also when
    // shutdown() or an earlier call already killed it) and its port is free. Safe to call twice.
    async stopAndWait() {
      api.shutdown();
      await backend.stop();
      s.backendRunning = false;
      await waitPortFree();
    },

    // For the updater, when the installer could not be started after stopAndWait(): undoes the shutdown and
    // starts the backend of the active variant again (the same start as after an install or a restart).
    // Does nothing when the manager was not shut down, has no variant to start, or shuts down again meanwhile
    // (the app is quitting after all).
    async resumeAfterStop() {
      if (!shuttingDown) return getState();
      const count = shutdownCount;
      await Promise.resolve(job?.promise); // the aborted job has ended before the state is touched
      if (shutdownCount !== count) return getState();
      const current = manifest && runtimeDir ? await readCurrent(runtimeDir).catch(() => null) : null;
      if (shutdownCount !== count) return getState();
      const variant = [s.variant, current?.variant].find((name) => hasVariant(manifest, name)) ?? null;
      shuttingDown = false;
      if (!variant || backend.isRunning()) return getState();
      startBackend(variant);
      scheduleCleanup();
      return getState();
    },

    // For the updater: what it needs to know about the engine in use
    updateInfo: () => ({ variant: s.variant, installedKeys: new Set(s.installedKeys), busy: busy() }),

    isBackendRunning: () => backend.isRunning(),
    openLogFolderPath: () => (dataDir ? logsDir(dataDir) : null),
    manifest,
  };
  return api;
}
