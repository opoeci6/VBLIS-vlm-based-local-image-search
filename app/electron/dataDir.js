// Where this run keeps its data (VBLIS_DATA_DIR, see api/paths.py) and Electron's own profile, decided
// once at start. api/runtime_boot.py picks the same data folder for command-line use. Nothing here
// imports 'electron': fs, path and the environment are handed in, so tests run without it.
//
// Dev leaves the data folder unset so the backend keeps using api/. Installed builds (NSIS puts an
// uninstaller next to the exe) use a per-user folder outside the install directory that updates
// replace; the portable build keeps its data in a folder beside the exe so it stays self-contained.
// A portable copy that can't make that folder (unzipped into Program Files) uses
// %LOCALAPPDATA%\VBLIS-portable instead, and says so the first time.
//
// The profile (userData: Chromium storage such as localStorage, and the single-instance lock) was
// %APPDATA%\app with package.json's name "app", shared by dev and every build; that folder is left
// alone, since another app may use the name. Dev and installed builds have their own folder in
// %APPDATA%, the portable build keeps it with its data.
import nodeFs from 'node:fs';
import nodePath from 'node:path';

// Must match "build.productName" in package.json, which names the exe and the NSIS uninstaller.
// app.getName() can't be used: Electron only reads a top-level productName, so it returns "app".
export const PRODUCT_NAME = 'VBLIS';
export const FALLBACK_NAME = `${PRODUCT_NAME}-portable`;
// In the fallback folder: the user agreed to keep the data there
export const FALLBACK_MARKER = '.portable-data';

export function isSameOrInside(child, parent, path = nodePath) {
  const relative = path.relative(parent, child);
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function isWritableDir(dir, { fs = nodeFs, path = nodePath, pid = process.pid } = {}) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    // Per process, so two instances started at once don't delete each other's probe
    const probe = path.join(dir, `.write-test-${pid}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns {dataDir, userDataDir, isInstalled, error, notice}.
 *   dataDir     null in dev unless VBLIS_DATA_DIR is set
 *   error       null, or {reason, dir} when the app can't start: 'unwritable' (nowhere to write), or
 *               'data-read-only' (the portable copy has data beside the exe that it can't write to;
 *               another folder would look like an empty library)
 *   notice      null, or {dir, markerFile} when the fallback folder still has to be announced
 *               (confirmFallback)
 * `appData` is app.getPath('appData').
 */
export function chooseFolders({ env, isPackaged, execPath, appData, fs = nodeFs, path = nodePath, pid = process.pid }) {
  const writable = (dir) => isWritableDir(dir, { fs, path, pid });
  const exeDir = path.dirname(execPath);
  const isInstalled = isPackaged && fs.existsSync(path.join(exeDir, `Uninstall ${PRODUCT_NAME}.exe`));
  const chosen = (dataDir, userDataDir, extra) => ({ dataDir, userDataDir, isInstalled, error: null, notice: null, ...extra });
  const checked = (dataDir, userDataDir) =>
    chosen(dataDir, userDataDir, writable(userDataDir) ? {} : { error: { reason: 'unwritable', dir: userDataDir } });
  const setDataDir = env.VBLIS_DATA_DIR || null;

  if (!isPackaged) return checked(setDataDir, path.join(appData, `${PRODUCT_NAME}-dev`));

  if (isInstalled) {
    const userDataDir = path.join(appData, PRODUCT_NAME);
    if (setDataDir) return checked(setDataDir, userDataDir);
    const localAppData = env.LOCALAPPDATA || appData;
    const dataDir = path.join(localAppData, PRODUCT_NAME);
    // Installed straight into that folder: keep the data out of the directory updates replace
    return checked(isSameOrInside(dataDir, exeDir, path) ? path.join(localAppData, `${PRODUCT_NAME}-data`) : dataDir, userDataDir);
  }

  const dataDir = path.join(exeDir, `${PRODUCT_NAME}-data`);
  const profile = path.join(dataDir, 'electron');
  if (setDataDir) return checked(setDataDir, profile);

  const existed = fs.existsSync(dataDir);
  if (writable(profile) && writable(dataDir)) return chosen(dataDir, profile);
  if (existed) return chosen(dataDir, profile, { error: { reason: 'data-read-only', dir: dataDir } });
  // Folders made before the write failed would pass for a used copy on the next start
  for (const made of [profile, dataDir]) {
    try {
      fs.rmdirSync(made); // empty folders only
    } catch {
      // not there
    }
  }

  if (env.LOCALAPPDATA) {
    const fallback = path.join(env.LOCALAPPDATA, FALLBACK_NAME);
    // Never mixed with the app's own files, which the user replaces to update
    const apart = !isSameOrInside(fallback, exeDir, path) && !isSameOrInside(exeDir, fallback, path);
    const fallbackProfile = path.join(fallback, 'electron');
    if (apart && writable(fallbackProfile) && writable(fallback)) {
      const markerFile = path.join(fallback, FALLBACK_MARKER);
      return chosen(fallback, fallbackProfile, { notice: fs.existsSync(markerFile) ? null : { dir: fallback, markerFile } });
    }
  }
  return chosen(dataDir, profile, { error: { reason: 'unwritable', dir: profile } });
}

/**
 * Asks once whether the fallback folder is fine; true to go on. `text` is fallbackNotice of
 * startupText.js, `showMessageBox` is dialog.showMessageBox (called without a parent window).
 */
export async function confirmFallback({ notice, text, showMessageBox, fs = nodeFs, logger = console }) {
  const { response } = await showMessageBox({
    type: 'warning',
    title: text.title,
    message: text.message,
    detail: text.detail,
    buttons: text.buttons, // [continue, quit]
    defaultId: 0,
    cancelId: 1, // Esc and closing the box quit
    noLink: true,
  });
  if (response !== 0) return false;
  try {
    fs.writeFileSync(notice.markerFile, '');
  } catch (error) {
    logger.warn(`[Data] Could not write ${notice.markerFile}, so this is asked again next time: ${error.message}`);
  }
  return true;
}
