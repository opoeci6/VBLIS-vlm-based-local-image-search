import { app, BrowserWindow, ipcMain, dialog, shell, Menu, protocol, net, session, clipboard } from 'electron';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { createServer, connect as connectSocket } from 'node:net';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { resolveRuntimeConfig } from './runtime/config.js';
import { readEmbeddedManifest } from './runtime/manifest.js';
import { createRuntimeManager } from './runtime/manager.js';
import { registerRuntimeIpc } from './runtime/ipc.js';
import { buildBackendEnv, createBackend, devLaunchSpec } from './runtime/backend.js';
import { resolveUpdateConfig } from './updates/config.js';
import { createUpdater } from './updates/updater.js';
import { registerUpdatesIpc } from './updates/ipc.js';
import { createInstallerSpawner } from './updates/spawnInstaller.js';
import { createProxyController, registerProxyIpc } from './proxy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// The built directory structure
process.env.APP_ROOT = path.join(__dirname, '..');

// 🚧 Use ['ENV_NAME'] avoid vite:define plugin - Vite@2.x
// Packaged builds ignore it: the window trusts that page and hands it the API token
export const VITE_DEV_SERVER_URL = app.isPackaged ? undefined : process.env['VITE_DEV_SERVER_URL'];
export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron');
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist');

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL ? path.join(process.env.APP_ROOT, 'public') : RENDERER_DIST;

// The built renderer is served from app://vblis instead of file://. It gets a real origin, which
// the backend's CORS rule names (api/security.py), and file:// pages lose the extra file access
// Electron gives them by default (grantFileProtocolExtraPrivileges fuse, package.json).
const APP_SCHEME = 'app';
const APP_HOST = 'vblis';
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;

// Must be called before the app is ready. "standard" parses app:// URLs like http (an origin,
// relative URLs, localStorage); "secure" makes it a secure context, like https.
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);

// The backend (api/main.py, app/src/config.js)
const API_HOST = '127.0.0.1';
const API_PORT = 8000;
const API_ORIGIN = `http://${API_HOST}:${API_PORT}`;

// Sent with every app:// response. Dev doesn't get it: the Vite dev server needs inline scripts
// and eval. Thumbnails and API calls go to the local backend only.
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  `img-src 'self' data: blob: ${API_ORIGIN}`,
  `connect-src ${API_ORIGIN}`,
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

// Parsed once, so a malformed dev URL fails at startup instead of inside a navigation check
const DEV_SERVER_ORIGIN = VITE_DEV_SERVER_URL ? new URL(VITE_DEV_SERVER_URL).origin : null;

// Our own pages: app://vblis in builds, the Vite dev server in dev. Node's URL gives custom
// schemes an opaque origin ("null"), so app:// is matched by protocol and host, and an opaque
// origin never matches the dev server.
function isTrustedUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (DEV_SERVER_ORIGIN) return parsed.origin !== 'null' && parsed.origin === DEV_SERVER_ORIGIN;
  return parsed.protocol === `${APP_SCHEME}:` && parsed.host === APP_HOST;
}

// The preload hands the API token to whatever page runs in the window, so the window only ever
// shows our own pages: no popups, no navigating elsewhere (a link, a redirect, a dropped file),
// no <webview>.
app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  const blockForeignNavigation = (event) => {
    if (isTrustedUrl(event.url)) return;
    event.preventDefault();
    console.warn(`[Security] Blocked navigation to ${event.url}`);
  };
  contents.on('will-navigate', blockForeignNavigation);
  contents.on('will-redirect', blockForeignNavigation);
  contents.on('will-attach-webview', (event) => event.preventDefault());
});

let win;
let runtime = null; // the runtime manager (packaged builds); dev uses devBackend
let devBackend = null;
let updater = null; // app updates (updates/updater.js), created once the app is ready
let proxyFile = null; // <userData>\proxy-settings.json, set once the app is ready; the backend reads it too
let quitInstallHandled = false; // before-quit: the update installer has been dealt with

// Shared secret between this app and its backend: the API is on localhost, so without it any
// website or local process could call it (read files, delete folders). Dev may reuse
// VBLIS_API_TOKEN so a plain browser tab on the Vite dev server can share it; packaged builds
// always use a fresh one.
const apiToken = (!app.isPackaged && process.env.VBLIS_API_TOKEN) || crypto.randomBytes(32).toString('hex');

// Folder where the backend keeps models, the index and caches (VBLIS_DATA_DIR, see api/paths.py).
// Dev leaves it unset so the backend keeps using api/. Installed builds (NSIS puts an uninstaller
// next to the exe) use a per-user folder outside the install directory that updates replace;
// the portable build keeps its data in a folder beside the exe so it stays self-contained.
// Must match "build.productName" in package.json, which names the exe and the NSIS uninstaller.
// app.getName() can't be used: Electron only reads a top-level productName, so it returns "app".
const PRODUCT_NAME = 'VBLIS';

function isSameOrInside(child, parent) {
  const relative = path.relative(parent, child);
  return !relative.startsWith('..') && !path.isAbsolute(relative);
}

function isInstalledBuild() {
  return fs.existsSync(path.join(path.dirname(process.execPath), `Uninstall ${PRODUCT_NAME}.exe`));
}

function resolveDataDir() {
  if (process.env.VBLIS_DATA_DIR) return process.env.VBLIS_DATA_DIR;
  if (!app.isPackaged) return null;

  const exeDir = path.dirname(process.execPath);
  if (isInstalledBuild()) {
    const localAppData = process.env.LOCALAPPDATA || app.getPath('appData');
    const dataDir = path.join(localAppData, PRODUCT_NAME);
    // Installed straight into that folder: keep the data out of the directory updates replace
    return isSameOrInside(dataDir, exeDir) ? path.join(localAppData, `${PRODUCT_NAME}-data`) : dataDir;
  }
  return path.join(exeDir, `${PRODUCT_NAME}-data`);
}

// Electron's own profile (userData: Chromium storage such as localStorage, and the
// single-instance lock). With package.json's name "app" it was %APPDATA%\app, shared by dev and
// every build; that folder is left alone, since another app may use the name. Dev and installed
// builds now get their own folder in %APPDATA%, the portable build keeps it with its data.
function resolveUserDataDir() {
  const appData = app.getPath('appData');
  if (!app.isPackaged) return path.join(appData, `${PRODUCT_NAME}-dev`);
  if (isInstalledBuild()) return path.join(appData, PRODUCT_NAME);
  return path.join(path.dirname(process.execPath), `${PRODUCT_NAME}-data`, 'electron');
}

function isWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    // Per process, so two instances started at once don't delete each other's probe
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

// A portable copy unzipped where the user can't write (Program Files) can't keep its profile or
// data there: say so, instead of quitting silently when the profile lock fails
const userDataDir = resolveUserDataDir();
const canWriteUserData = isWritableDir(userDataDir);
if (canWriteUserData) {
  app.setPath('userData', userDataDir);
} else {
  // Chromium still writes some caches while quitting; keep them out of the old %APPDATA%\app
  app.setPath('userData', path.join(app.getPath('temp'), `${PRODUCT_NAME}-startup-error`));
  dialog.showErrorBox(
    `${PRODUCT_NAME} can't start`,
    `${PRODUCT_NAME} keeps its data in\n${userDataDir}\nbut can't write there.\n\n` +
      'If this is the portable version, move its folder somewhere you can write to (not Program Files), or use the installer.'
  );
}

// One instance per profile: a second one would start a second backend on the same data folder.
// Requested after userData is set, because the lock lives there.
const hasSingleInstanceLock = canWriteUserData && app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

// The lock is per profile, so dev, portable and installed copies can run side by side, but each
// starts a backend on the same port. Wait a moment for the port (the backend of a window that was
// just closed takes a moment to exit) before refusing to start.
function isPortFree(port, host) {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => server.close(() => resolve(true)));
  });
}

async function waitForPortFree(port, host, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await isPortFree(port, host))) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return true;
}

// One probe: does something accept connections on the port? (The runtime manager polls it after a backend start.)
function isPortOpen(port, host, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = connectSocket({ port, host });
    const finish = (open) => {
      socket.destroy();
      resolve(open);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

const notFound = () => new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });

// Serves app://vblis/<path> from RENDERER_DIST and nothing outside it
function registerAppProtocol() {
  protocol.handle(APP_SCHEME, async (request) => {
    const { host, pathname } = new URL(request.url);
    if (host !== APP_HOST) return notFound();
    let filePath;
    try {
      filePath = path.resolve(RENDERER_DIST, `.${decodeURIComponent(pathname)}`);
    } catch {
      return notFound(); // malformed %-escape
    }
    if (filePath.includes('\0') || !isSameOrInside(filePath, RENDERER_DIST)) return notFound();
    try {
      if (!(await fs.promises.stat(filePath)).isFile()) return notFound();
    } catch {
      return notFound();
    }
    const response = await net.fetch(pathToFileURL(filePath).toString());
    const headers = new Headers(response.headers);
    headers.set('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  });
}

// Electron grants every permission request by default. The app needs none (camera, notifications,
// clipboard, devices...), so all are denied.
function denyAllPermissions() {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    console.warn(`[Security] Denied permission "${permission}" for ${details.requestingUrl}`);
    callback(false);
  });
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
}

// IPC is only for our own page (isTrustedUrl), not for anything else that ends up in the window
function isTrustedSender(event) {
  return !!event.senderFrame && isTrustedUrl(event.senderFrame.url);
}

function handleTrusted(channel, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error(`Blocked IPC "${channel}" from an untrusted page`);
    return handler(event, ...args);
  });
}

function onTrusted(channel, listener) {
  ipcMain.on(channel, (event, ...args) => {
    if (isTrustedSender(event)) listener(event, ...args);
  });
}

// How the backend starts is decided once. Dev spawns the repository's venv, as before. Packaged builds
// (and dev with VBLIS_RUNTIME_MANIFEST_FILE, see runtime/config.js) go through the runtime manager:
// bundled Python + packs downloaded on first start, supervised, with a setup screen in the window.
const DEV_API_DIR = path.join(__dirname, '../../api');
const runtimeConfig = resolveRuntimeConfig({
  isPackaged: app.isPackaged,
  env: process.env,
  resourcesPath: process.resourcesPath,
  devApiDir: DEV_API_DIR,
  dataDir: resolveDataDir(),
  embedded: readEmbeddedManifest(),
});
const useRuntime = runtimeConfig.mode === 'runtime';

// The backend learns where the proxy setting is (it reads the file for each request, so a change needs
// no restart). A copy: process.env stays as it is, because other child processes inherit it.
function backendBaseEnv() {
  return proxyFile ? { ...process.env, VBLIS_PROXY_FILE: proxyFile } : process.env;
}

function startDevBackend() {
  devBackend = createBackend({ logDir: null });
  devBackend.start(devLaunchSpec({
    apiDir: DEV_API_DIR,
    env: buildBackendEnv({ baseEnv: backendBaseEnv(), token: apiToken, dataDir: resolveDataDir() }),
  }));
}

// "Use files I already have" (runtime setup screen): the parts of a pack, picked in a file dialog
async function pickRuntimeFiles() {
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    defaultPath: app.getPath('downloads'),
    properties: ['openFile', 'multiSelections'],
  });
  return canceled || filePaths.length === 0 ? null : filePaths;
}

function stopBackends() {
  runtime?.shutdown();
  devBackend?.killNow();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    title: PRODUCT_NAME,
    frame: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // Electron's defaults, set explicitly
      sandbox: true,
      webSecurity: true,
      additionalArguments: [`--vblis-api-token=${apiToken}`, ...(useRuntime ? ['--vblis-runtime=1'] : [])],
    },
  });

  win.setMenuBarVisibility(false);
  Menu.setApplicationMenu(null);

  if (VITE_DEV_SERVER_URL) {
    win.loadURL(VITE_DEV_SERVER_URL);
    // win.webContents.openDevTools();
  } else {
    win.loadURL(`${APP_ORIGIN}/index.html`);
  }
}

app.on('window-all-closed', () => {
  stopBackends();
  if (process.platform !== 'darwin') {
    app.quit();
    win = null;
  }
});

// Quitting kills the backends at once. When a verified update is waiting (installOnQuit), the quit is
// held until the backend process is really gone and the installer has been started, then repeated: the
// flag lets that second pass through. (window-all-closed calls stopBackends and app.quit(), which ends
// up here too.)
app.on('before-quit', (event) => {
  stopBackends();
  if (quitInstallHandled || !updater) return;
  const pending = updater.installOnQuit();
  if (!pending) return;
  quitInstallHandled = true;
  event.preventDefault();
  pending
    .catch((error) => console.error('[Updates] Could not start the installer while quitting:', error))
    .finally(() => app.quit());
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

app.whenReady().then(async () => {
  // Quitting (a second instance, or the profile folder can't be written): no backend, no window
  if (!hasSingleInstanceLock) return;

  if (!(await waitForPortFree(API_PORT, API_HOST))) {
    dialog.showErrorBox(
      `${PRODUCT_NAME} is already running`,
      `Port ${API_PORT} is in use, so ${PRODUCT_NAME} can't start its search service.\n\n` +
        `Another copy of ${PRODUCT_NAME} (installed, portable or dev) is probably open: close it and start ${PRODUCT_NAME} again. ` +
        `If none is open, another program is using port ${API_PORT}.`
    );
    app.quit();
    return;
  }

  registerAppProtocol();
  denyAllPermissions();

  // The proxy setting goes to the default session, which the updater's and the runtime packs' net.fetch
  // use. The window's requests to http://127.0.0.1:8000 always stay direct (the bypass rules). Done
  // before anything downloads or starts; a failure here must never keep the app from starting.
  proxyFile = path.join(app.getPath('userData'), 'proxy-settings.json');
  try {
    const proxyController = createProxyController({ session: session.defaultSession, file: proxyFile });
    await proxyController.apply();
    registerProxyIpc({ handleTrusted, controller: proxyController });
  } catch (error) {
    console.error('[Proxy] Could not set up the proxy setting:', error);
  }

  if (useRuntime) {
    runtime = createRuntimeManager({
      config: runtimeConfig,
      env: backendBaseEnv(),
      apiToken,
      settingsFile: path.join(app.getPath('userData'), 'runtime-settings.json'),
      fetch: (url, init) => net.fetch(url, init),
      pickFiles: pickRuntimeFiles,
      getGPUInfo: () => app.getGPUInfo('complete'),
      waitPortFree: () => waitForPortFree(API_PORT, API_HOST),
      isPortOpen: () => isPortOpen(API_PORT, API_HOST),
    });
    registerRuntimeIpc({ handleTrusted, manager: runtime, getWindow: () => win, shell, clipboard });
  } else {
    startDevBackend();
  }
  createWindow();
  runtime?.start().catch((error) => console.error('[Runtime] Could not start the runtime manager:', error));

  // App updates, in every build: installed builds download and install, the portable build and dev only
  // tell (VBLIS_UPDATE_* in updates/config.js are for local tests)
  const updateConfig = resolveUpdateConfig({
    env: process.env,
    isPackaged: app.isPackaged,
    isInstalled: app.isPackaged && isInstalledBuild(),
    dataDir: resolveDataDir(),
    userDataDir: app.getPath('userData'),
  });
  updater = createUpdater({
    currentVersion: app.getVersion(),
    kind: updateConfig.kind,
    downloadDir: updateConfig.downloadDir,
    publicKeyPem: updateConfig.publicKeyPem,
    releasesUrl: updateConfig.releasesUrl,
    fetch: (url, init) => net.fetch(url, init),
    getRuntimeInfo: () => runtime?.updateInfo() ?? { variant: null, installedKeys: new Set(), busy: false },
    stopBackend: () => (runtime ? runtime.stopAndWait() : devBackend?.stop()),
    // the installer could not be started after the backend was stopped
    restartBackend: () => (runtime ? runtime.resumeAfterStop() : startDevBackend()),
    spawnInstaller: createInstallerSpawner({ resourcesPath: process.resourcesPath }),
    quit: () => app.quit(),
    openExternal: (url) => shell.openExternal(url),
  });
  registerUpdatesIpc({ handleTrusted, updater, getWindow: () => win });
  updater.cleanup().catch((error) => console.error('[Updates] Clean-up failed:', error));
  
  // IPC handlers: only our own page may call them (handleTrusted/onTrusted)
  // Since Electron 43 dialogs open in Downloads unless told otherwise: start where the last pick
  // was made (the folder containing it), else in Pictures
  let lastDialogDirectory = null;
  handleTrusted('dialog:openDirectory', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      defaultPath: lastDialogDirectory || app.getPath('pictures'),
      properties: ['openDirectory', 'multiSelections']
    });
    if (canceled) {
      return null;
    } else {
      lastDialogDirectory = path.dirname(filePaths[0]);
      return filePaths;
    }
  });

  // One certificate or key file for HTTPS in network sharing. `kind` picks the filters; anything else is refused.
  const FILE_DIALOG_FILTERS = {
    certificate: [{ name: 'Certificates', extensions: ['pem', 'crt', 'cer'] }, { name: 'All files', extensions: ['*'] }],
    key: [{ name: 'Private keys', extensions: ['pem', 'key'] }, { name: 'All files', extensions: ['*'] }]
  };
  handleTrusted('dialog:openFile', async (event, kind) => {
    if (typeof kind !== 'string' || !Object.hasOwn(FILE_DIALOG_FILTERS, kind)) return null;
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      defaultPath: lastDialogDirectory || app.getPath('documents'),
      properties: ['openFile'],
      filters: FILE_DIALOG_FILTERS[kind]
    });
    if (canceled || filePaths.length === 0) return null;
    lastDialogDirectory = path.dirname(filePaths[0]);
    return filePaths[0];
  });

  // Where to save one file. `kind` picks the dialog; the renderer never supplies any part of the path.
  // 'export' is the index file for another device (replica mode).
  const SAVE_DIALOGS = {
    export: () => ({
      defaultName: `VBLIS-${new Date().toLocaleDateString('sv-SE')}.vblis-export`,
      filters: [{ name: 'VBLIS export', extensions: ['vblis-export'] }]
    })
  };
  handleTrusted('dialog:saveFile', async (event, kind) => {
    if (typeof kind !== 'string' || !Object.hasOwn(SAVE_DIALOGS, kind)) return null;
    const { defaultName, filters } = SAVE_DIALOGS[kind]();
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(lastDialogDirectory || app.getPath('documents'), defaultName),
      filters
    });
    if (canceled || !filePath) return null;
    lastDialogDirectory = path.dirname(filePath);
    return filePath;
  });

  handleTrusted('shell:openInExplorer', (event, filePath) => {
    if (fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
      return { success: true };
    } else {
      return { success: false, error: 'File no longer exists.' };
    }
  });

  // The session denies the web clipboard permission, so the renderer copies through here
  handleTrusted('clipboard:writeText', (event, text) => {
    if (typeof text !== 'string' || text.length === 0 || text.length > 32768) {
      return { success: false, error: 'Nothing to copy.' };
    }
    clipboard.writeText(text);
    return { success: true };
  });

  handleTrusted('fs:isDirectory', (event, filePath) => {
    try {
      return fs.existsSync(filePath) && fs.statSync(filePath).isDirectory();
    } catch {
      return false;
    }
  });

  // Window Controls
  onTrusted('window:minimize', () => {
    win.minimize();
  });

  onTrusted('window:maximize', () => {
    if (win.isMaximized()) {
      win.unmaximize();
    } else {
      win.maximize();
    }
  });

  onTrusted('window:close', () => {
    win.close();
  });
});
