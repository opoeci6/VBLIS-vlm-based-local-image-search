// The updater: looks for a newer release on GitHub, checks it against the signed SHA256SUMS.txt,
// downloads the installer in the background and installs it when the user restarts (or when the app is
// closed). Nothing is trusted but the signature: the release list only says where to look, and every file
// is compared with a hash from the signed list. Everything outside this file is injected (see
// createUpdater), so tests run without Electron, a network or a process.
//
// State (getState), sent to the window as it changes:
//   {version, kind, phase, latest, progress, error, checkedAt}
//   kind      installer | portable | dev | dry-run
//             installer: an NSIS install, downloads and installs. portable, dev: tell only. dry-run: like
//             installer, but install() only logs what it would run (local tests, never a packaged build).
//   phase     idle | checking | available | downloading | ready | installing | error
//   latest    null, or {version, publishedAt, installerBytes, packsBytes}. packsBytes is what the runtime
//             packs of the new version would download for the variant in use (0: nothing, null: unknown).
//   progress  null, or {bytesDone, bytesTotal} while downloading
//   error     null, or {code}: offline | unavailable | unverified | no_installer | download_failed |
//             disk_full | busy | install_failed. `latest` stays set when the release is known, so the
//             window can still offer the release page.
//   checkedAt ISO time of the last answer from GitHub, or null
import crypto from 'node:crypto';
import nodeFs from 'node:fs';
import path from 'node:path';
import { RELEASES_PAGE, RELEASES_URL, MANIFEST_NAME, SIGNATURE_NAME, SUMS_NAME, installerName } from './config.js';
import { UpdateError } from './errors.js';
import { fetchLimited } from './http.js';
import { findUpdate } from './releases.js';
import { parseSums, verifySums } from './signature.js';
import { UPDATE_PUBLIC_KEY_PEM } from './publicKey.js';
import { compareVersions, parseVersion } from './version.js';
import { RuntimeError, fromFsError } from '../runtime/errors.js';
import { downloadPart as defaultDownloadPart } from '../runtime/download.js';
import { hasVariant, validateManifest, variantSizes } from '../runtime/manifest.js';

const KINDS = new Set(['installer', 'portable', 'dev', 'dry-run']);
const DOWNLOAD_KINDS = new Set(['installer', 'dry-run']);
// check() leaves these alone
const WORKING_PHASES = new Set(['checking', 'downloading', 'ready', 'installing']);

const MAX_SIGNED_FILE_BYTES = 64 * 1024; // SHA256SUMS.txt and its signature
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;

// The installer's own switches (electron-builder, NSIS): /S silent, --updated "this is an update",
// --force-run start the app again afterwards. Closing the app and installing then (installOnQuit) must
// not start it again.
const INSTALL_ARGS = ['/S', '--updated', '--force-run'];
const INSTALL_ON_QUIT_ARGS = ['/S', '--updated'];

const sha256Hex = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/**
 * options:
 *   currentVersion   app.getVersion()
 *   kind             see above
 *   fetch            net.fetch in the app
 *   downloadDir      where the installer is kept (<data>\updates); null for kinds that never download
 *   publicKeyPem     the key that checks the signature (null: nothing can be verified)
 *   releasesUrl      the release list (an override is for local tests)
 *   getRuntimeInfo() {variant, installedKeys: Set, busy}: the runtime manager's view (see manager.updateInfo)
 *   stopBackend()    stops the search service and waits until it is gone
 *   restartBackend() optional: called when the installer could not be started after the backend was stopped
 *   spawnInstaller(file, args)  starts the installer detached; resolves when it runs, throws if it can't
 *   quit()           app.quit
 *   openExternal(url) shell.openExternal
 *   everything else is for tests (downloadPart, fs, now, logger, stateIntervalMs)
 */
export function createUpdater(options) {
  const {
    currentVersion,
    fetch: fetchFn,
    downloadDir = null,
    publicKeyPem = UPDATE_PUBLIC_KEY_PEM,
    releasesUrl = RELEASES_URL,
    getRuntimeInfo = () => ({ variant: null, installedKeys: new Set(), busy: false }),
    stopBackend = async () => {},
    restartBackend = null,
    spawnInstaller,
    quit = () => {},
    openExternal,
    downloadPart = defaultDownloadPart,
    fs: fsApi = nodeFs,
    now = Date.now,
    logger = console,
    stateIntervalMs = 250,
  } = options;
  const kind = KINDS.has(options.kind) ? options.kind : 'dev';
  const canDownload = DOWNLOAD_KINDS.has(kind) && !!downloadDir;

  const s = { phase: 'idle', latest: null, progress: null, error: null, checkedAt: null };
  const subscribers = new Set();
  const abort = new AbortController();
  let htmlUrl = null; // of the release in `latest`, already checked (releases.js)
  let readyFile = null; // the verified installer, in phase ready
  let readyHash = null; // the signed SHA-256 it was downloaded against (checked again before it is started)
  let quitInstallStarted = false;
  let checkPromise = null;
  let downloadPromise = null;
  let emitTimer = null;
  let lastEmit = 0;

  // ---- state ----------------------------------------------------------------------------

  function getState() {
    return {
      version: currentVersion,
      kind,
      phase: s.phase,
      latest: s.latest ? { ...s.latest } : null,
      progress: s.progress ? { ...s.progress } : null,
      error: s.error ? { ...s.error } : null,
      checkedAt: s.checkedAt,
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
        logger.warn?.('[Updates] A state listener failed:', error);
      }
    }
  }

  // Progress is throttled (the last one is always sent); everything else goes out at once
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

  // The problem ends the current step; `latest` stays when the release is known
  function fail(code, detail) {
    logger.warn?.(`[Updates] ${code}${detail ? `: ${detail}` : ''}`);
    s.phase = 'error';
    s.error = { code };
    s.progress = null;
    readyFile = null;
    readyHash = null;
    emit();
  }

  // The installer on disk is hashed again right before it is started: it sat in a folder the user (and
  // anything running as the user) can write to. false when it cannot be read or does not match.
  async function installerIsIntact(file, expected) {
    try {
      const hash = crypto.createHash('sha256');
      for await (const chunk of fsApi.createReadStream(file)) hash.update(chunk);
      return hash.digest('hex') === expected;
    } catch (error) {
      logger.warn?.(`[Updates] The installer could not be read: ${error?.message ?? error}`);
      return false;
    }
  }

  // A file that is not what was downloaded: never started, and deleted (best effort)
  async function refuseChangedInstaller(file) {
    try {
      await fsApi.promises.rm(file, { force: true });
    } catch (error) {
      logger.warn?.(`[Updates] Could not delete ${file}: ${error?.message ?? error}`);
    }
    fail('unverified', 'The downloaded installer changed after it was verified.');
  }

  // ---- checking ---------------------------------------------------------------------------

  // The signed list of hashes: Map name -> sha256. Throws UpdateError (offline, or unverified for
  // everything else: no such files, too big, wrong signature, damaged list).
  async function loadSignedSums(release) {
    const sumsAsset = release.assets.get(SUMS_NAME);
    const signatureAsset = release.assets.get(SIGNATURE_NAME);
    if (!sumsAsset || !signatureAsset) throw new UpdateError('unverified', 'The release has no signed SHA256SUMS.txt.');
    let sumsBytes;
    let signatureBytes;
    try {
      sumsBytes = await fetchLimited({ fetch: fetchFn, url: sumsAsset.url, maxBytes: MAX_SIGNED_FILE_BYTES, signal: abort.signal });
      signatureBytes = await fetchLimited({ fetch: fetchFn, url: signatureAsset.url, maxBytes: MAX_SIGNED_FILE_BYTES, signal: abort.signal });
    } catch (error) {
      if (error instanceof UpdateError && error.code === 'unavailable') throw new UpdateError('unverified', error.detail);
      throw error;
    }
    if (!verifySums({ sumsBytes, signatureText: signatureBytes.toString('utf8'), publicKeyPem })) {
      throw new UpdateError('unverified', publicKeyPem ? 'The signature of SHA256SUMS.txt does not match.' : 'This build has no update key.');
    }
    return parseSums(sumsBytes.toString('utf8'));
  }

  // Bytes of runtime packs the new version would download for the variant in use. Any problem (no
  // manifest, wrong hash, invalid, unknown variant) makes it null: the update itself is still offered.
  async function packsBytesOf(release, sums) {
    try {
      const asset = release.assets.get(MANIFEST_NAME);
      const expected = sums.get(MANIFEST_NAME);
      if (!asset || !expected) return null;
      const bytes = await fetchLimited({ fetch: fetchFn, url: asset.url, maxBytes: MAX_MANIFEST_BYTES, signal: abort.signal });
      if (sha256Hex(bytes) !== expected) {
        logger.warn?.('[Updates] runtime-manifest.json does not match its SHA-256; the size of the packs is unknown.');
        return null;
      }
      const manifest = validateManifest(bytes.toString('utf8'));
      const info = getRuntimeInfo();
      if (!info || !hasVariant(manifest, info.variant)) return null;
      return variantSizes(manifest, info.variant, info.installedKeys ?? new Set()).downloadBytes;
    } catch (error) {
      logger.warn?.(`[Updates] The size of the packs is unknown: ${error?.message ?? error}`);
      return null;
    }
  }

  async function runCheck() {
    s.phase = 'checking';
    s.error = null;
    s.latest = null;
    s.progress = null;
    readyFile = null;
    htmlUrl = null;
    emit();

    let release;
    try {
      release = await findUpdate({ fetch: fetchFn, currentVersion, url: releasesUrl, signal: abort.signal });
    } catch (error) {
      return failFrom(error);
    }
    s.checkedAt = new Date(now()).toISOString();
    if (!release) {
      s.phase = 'idle';
      emit();
      return undefined;
    }

    const name = installerName(release.version);
    const installer = release.assets.get(name) ?? null;
    htmlUrl = release.htmlUrl;
    s.latest = { version: release.version, publishedAt: release.publishedAt, installerBytes: installer ? installer.size : null, packsBytes: null };

    let sums;
    try {
      sums = await loadSignedSums(release);
    } catch (error) {
      return failFrom(error);
    }

    const hash = sums.get(name);
    if (!installer || !hash || installer.size <= 0) {
      s.latest.installerBytes = null;
      return fail('no_installer', `${name} is missing from the release or from its signed hash list.`);
    }

    s.latest.packsBytes = await packsBytesOf(release, sums);
    s.phase = 'available';
    emit();
    if (!canDownload) return undefined;
    downloadPromise = download({ name, size: installer.size, sha256: hash }, installer.url);
    return undefined;
  }

  function failFrom(error) {
    if (error instanceof UpdateError) return fail(error.code, error.detail);
    logger.error?.('[Updates] Unexpected error:', error);
    return fail('unavailable', String(error?.message ?? error));
  }

  // ---- downloading ------------------------------------------------------------------------

  // downloadPart resumes a partial file and reuses a complete one whose SHA-256 matches (without a request)
  async function download(part, url) {
    s.phase = 'downloading';
    s.progress = { bytesDone: 0, bytesTotal: part.size };
    emit();
    try {
      const file = await downloadPart({
        part,
        url,
        dir: downloadDir,
        fetch: fetchFn,
        signal: abort.signal,
        onProgress: ({ bytesDone, bytesTotal }) => {
          s.progress = { bytesDone, bytesTotal };
          emit({ throttle: true });
        },
      });
      readyFile = file;
      readyHash = part.sha256;
      s.phase = 'ready';
      s.progress = null;
      s.error = null;
      emit();
    } catch (error) {
      const problem = error instanceof RuntimeError ? error : fromFsError(error);
      const code = problem.code === 'disk_full' ? 'disk_full' : problem.code === 'hash_mismatch' ? 'unverified' : 'download_failed';
      fail(code, `${problem.code}: ${problem.detail}`);
    }
  }

  // ---- installing -------------------------------------------------------------------------

  const api = {
    getState,

    subscribe(callback) {
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    },

    // Resolves when the check is done; a download that follows goes on in the background (state events)
    async check() {
      if (WORKING_PHASES.has(s.phase)) return getState();
      checkPromise = runCheck().catch(failFrom);
      await checkPromise;
      return getState();
    },

    // Test helper: resolves when the check and the download after it have ended
    async whenIdle() {
      await checkPromise;
      await downloadPromise;
    },

    // "Restart to update": stop the search service, start the installer, quit. Only with a verified
    // installer on disk, and not while the runtime manager is busy with the packs.
    async install() {
      if (s.phase !== 'ready' || !readyFile) return getState();
      let busy = false;
      try {
        busy = !!getRuntimeInfo()?.busy;
      } catch {
        busy = false;
      }
      if (busy) {
        s.error = { code: 'busy' };
        emit();
        return getState();
      }
      const file = readyFile;
      const expected = readyHash;
      s.error = null;
      s.phase = 'installing';
      emit();
      // before the backend is stopped: a refused file must leave the app as it was
      if (!(await installerIsIntact(file, expected))) {
        await refuseChangedInstaller(file);
        return getState();
      }
      if (kind === 'dry-run') {
        logger.log?.(`[Updates] Dry run: would start "${file}" ${INSTALL_ARGS.join(' ')} and quit. Nothing was started.`);
        return getState();
      }
      try {
        await stopBackend();
        await spawnInstaller(file, INSTALL_ARGS);
      } catch (error) {
        logger.error?.('[Updates] The installer could not be started:', error);
        fail('install_failed', String(error?.message ?? error));
        if (restartBackend) {
          try {
            await restartBackend();
          } catch (restartError) {
            logger.error?.('[Updates] The search service could not be started again:', restartError);
          }
        }
        return getState();
      }
      try {
        quit();
      } catch (error) {
        logger.error?.('[Updates] quit failed:', error);
      }
      return getState();
    },

    // For before-quit: with a verified installer waiting, a promise that checks the file again, stops the
    // search service and starts the installer (it does not start the app again). It resolves true when
    // the installer was started and false when the file was refused (the quit just goes on); it rejects
    // when the installer cannot start. null otherwise, and after the first time.
    installOnQuit() {
      if (kind === 'dry-run' || quitInstallStarted || s.phase !== 'ready' || !readyFile) return null;
      quitInstallStarted = true;
      const file = readyFile;
      const expected = readyHash;
      s.phase = 'installing';
      emit();
      return (async () => {
        if (!(await installerIsIntact(file, expected))) {
          await refuseChangedInstaller(file);
          return false;
        }
        await stopBackend();
        await spawnInstaller(file, INSTALL_ON_QUIT_ARGS);
        return true;
      })();
    },

    // At start: installers of this version or older (what an update left behind), and their partial
    // downloads. Only plain files of downloadDir that are named like ours.
    async cleanup() {
      if (!downloadDir) return;
      const current = parseVersion(currentVersion);
      if (!current) return;
      let entries;
      try {
        entries = await fsApi.promises.readdir(downloadDir, { withFileTypes: true });
      } catch {
        return; // no folder yet
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const match = /^VBLIS-Setup-(.+)\.exe(?:\.partial|\.json)?$/.exec(entry.name);
        const version = match ? parseVersion(match[1]) : null;
        if (!version || compareVersions(version, current) > 0) continue;
        try {
          await fsApi.promises.rm(path.join(downloadDir, entry.name), { force: true });
        } catch (error) {
          logger.warn?.(`[Updates] Could not delete ${entry.name}:`, error);
        }
      }
    },

    // The release page of the version in `latest` (or the list of releases), only an address that was checked
    async openReleasePage() {
      const url = htmlUrl ?? RELEASES_PAGE;
      try {
        await openExternal(url);
        return true;
      } catch (error) {
        logger.warn?.('[Updates] Could not open the release page:', error);
        return false;
      }
    },

    // For quitting and for tests: stops a running check or download (a partial file stays and resumes)
    dispose() {
      clearTimeout(emitTimer);
      abort.abort();
    },
  };
  return api;
}
