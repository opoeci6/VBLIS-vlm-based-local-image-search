// Where releases come from, what their files are called, and the settings of this run (kind of build,
// download folder, key). Pure functions of their inputs, so tests can feed them anything.
import fs from 'node:fs';
import path from 'node:path';
import { UPDATE_PUBLIC_KEY_PEM } from './publicKey.js';

export const REPO = 'opoeci6/VBLIS-vlm-based-local-image-search';
export const RELEASES_URL = `https://api.github.com/repos/${REPO}/releases?per_page=30`;
export const RELEASES_PAGE = `https://github.com/${REPO}/releases`;

export const SUMS_NAME = 'SHA256SUMS.txt';
export const SIGNATURE_NAME = 'SHA256SUMS.txt.sig';
export const MANIFEST_NAME = 'runtime-manifest.json';

export const installerName = (version) => `VBLIS-Setup-${version}.exe`;

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

// The address that replaces RELEASES_URL (VBLIS_UPDATE_RELEASES_URL, for local tests): https, or http to
// this computer only. Returns the normalised address, or throws Error with the reason.
export function normalizeReleasesUrl(input) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 2048) throw new Error('The address is empty or too long.');
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error('The address is not a valid URL.');
  }
  const secure = url.protocol === 'https:';
  if (!secure && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new Error('The address must start with https:// (http:// only works for this computer).');
  }
  if (!url.hostname) throw new Error('The address has no host.');
  if (url.username || url.password) throw new Error('The address must not contain a user name or password.');
  return url.href;
}

/**
 * What this run of the app does about updates.
 *   env            process.env
 *   isPackaged     app.isPackaged
 *   isInstalled    a packaged build installed by the NSIS installer (not the portable one)
 *   dataDir        the data folder (dataDir.js; null in dev unless VBLIS_DATA_DIR is set)
 *   userDataDir    app.getPath('userData')
 * Returns {kind, downloadDir, releasesUrl, publicKeyPem}. `kind` is 'installer', 'portable', 'dev' or
 * 'dry-run' (see updater.js). downloadDir is null for the kinds that never download.
 * The dry run and the key file are dev only: a packaged build ignores VBLIS_UPDATE_DRY_RUN and
 * VBLIS_UPDATE_PUBLIC_KEY_FILE.
 */
export function resolveUpdateConfig({ env = {}, isPackaged, isInstalled = false, dataDir = null, userDataDir = null, readFile = fs.readFileSync, logger = console }) {
  let releasesUrl = RELEASES_URL;
  if (env.VBLIS_UPDATE_RELEASES_URL) {
    try {
      releasesUrl = normalizeReleasesUrl(env.VBLIS_UPDATE_RELEASES_URL);
    } catch (error) {
      logger.warn?.(`[Updates] Ignoring VBLIS_UPDATE_RELEASES_URL: ${error.message}`);
    }
  }

  let publicKeyPem = UPDATE_PUBLIC_KEY_PEM;
  if (!isPackaged && env.VBLIS_UPDATE_PUBLIC_KEY_FILE) {
    try {
      publicKeyPem = readFile(env.VBLIS_UPDATE_PUBLIC_KEY_FILE, 'utf8');
    } catch (error) {
      logger.warn?.(`[Updates] Could not read VBLIS_UPDATE_PUBLIC_KEY_FILE: ${error.message}`);
    }
  }

  let kind;
  let downloadDir = null;
  if (isPackaged) {
    kind = isInstalled && dataDir ? 'installer' : 'portable';
    if (kind === 'installer') downloadDir = path.join(dataDir, 'updates');
  } else if (env.VBLIS_UPDATE_DRY_RUN === '1') {
    // Never api/: the dev backend keeps its own data there
    const base = dataDir ?? userDataDir;
    if (base) {
      kind = 'dry-run';
      downloadDir = path.join(base, 'updates');
    } else {
      kind = 'dev';
    }
  } else {
    kind = 'dev';
  }
  return { kind, downloadDir, releasesUrl, publicKeyPem };
}
