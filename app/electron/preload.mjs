import { ipcRenderer, contextBridge, webUtils } from 'electron';

// Passed by main.js through webPreferences.additionalArguments
const TOKEN_ARG = '--vblis-api-token=';
const apiToken = process.argv.find((arg) => arg.startsWith(TOKEN_ARG))?.slice(TOKEN_ARG.length) ?? '';
// Present only when the runtime manager is active (packaged builds, or dev with VBLIS_RUNTIME_MANIFEST_FILE)
const hasRuntime = process.argv.includes('--vblis-runtime=1');

// The setup screen's side of the runtime manager (app/electron/runtime/ipc.js). onState never hands
// the IPC event to the page; it returns the function that stops listening.
const runtime = {
  getState: () => ipcRenderer.invoke('runtime:getState'),
  install: (variant) => ipcRenderer.invoke('runtime:install', variant),
  cancel: () => ipcRenderer.invoke('runtime:cancel'),
  retry: () => ipcRenderer.invoke('runtime:retry'),
  useLocalFiles: (variant) => ipcRenderer.invoke('runtime:useLocalFiles', variant),
  repair: () => ipcRenderer.invoke('runtime:repair'),
  switchVariant: (variant) => ipcRenderer.invoke('runtime:switchVariant', variant),
  removeUnused: () => ipcRenderer.invoke('runtime:removeUnused'),
  restartBackend: () => ipcRenderer.invoke('runtime:restartBackend'),
  openLogFolder: () => ipcRenderer.invoke('runtime:openLogFolder'),
  openDownloadPage: () => ipcRenderer.invoke('runtime:openDownloadPage'),
  copyLinks: (variant) => ipcRenderer.invoke('runtime:copyLinks', variant),
  getDownloadSource: () => ipcRenderer.invoke('runtime:getDownloadSource'),
  setDownloadSource: (choice) => ipcRenderer.invoke('runtime:setDownloadSource', choice),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('runtime:state', listener);
    return () => {
      ipcRenderer.removeListener('runtime:state', listener);
    };
  },
};

// App updates (app/electron/updates/ipc.js), in every desktop build. No arguments: the page chooses
// nothing but the action.
const updates = {
  getState: () => ipcRenderer.invoke('updates:getState'),
  check: () => ipcRenderer.invoke('updates:check'),
  download: () => ipcRenderer.invoke('updates:download'),
  cancel: () => ipcRenderer.invoke('updates:cancel'),
  install: () => ipcRenderer.invoke('updates:install'),
  openReleasePage: () => ipcRenderer.invoke('updates:openReleasePage'),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('updates:state', listener);
    return () => {
      ipcRenderer.removeListener('updates:state', listener);
    };
  },
};

// The proxy for downloads and updates (app/electron/proxy.js), in every desktop build. set() takes
// {mode: 'system' | 'none' | 'custom', address}; the main process validates it.
const proxy = {
  get: () => ipcRenderer.invoke('proxy:get'),
  set: (choice) => ipcRenderer.invoke('proxy:set', choice),
};

contextBridge.exposeInMainWorld('electronAPI', {
  apiToken,
  updates,
  proxy,
  ...(hasRuntime ? { runtime } : {}),
  openDirectory: () => ipcRenderer.invoke('dialog:openDirectory'),
  openFile: (kind) => ipcRenderer.invoke('dialog:openFile', kind),
  saveFile: (kind) => ipcRenderer.invoke('dialog:saveFile', kind),
  openInExplorer: (filePath) => ipcRenderer.invoke('shell:openInExplorer', filePath),
  isDirectory: (filePath) => ipcRenderer.invoke('fs:isDirectory', filePath),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  copyText: (text) => ipcRenderer.invoke('clipboard:writeText', text),
  minimize: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  close: () => ipcRenderer.send('window:close'),
});
