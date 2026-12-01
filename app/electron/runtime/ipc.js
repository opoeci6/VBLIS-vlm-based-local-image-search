// The renderer's side of the runtime manager. Every handler goes through handleTrusted (main.js), so
// only our own page can call it. The renderer never supplies a path or an address: it names a
// variant (a key of the manifest) or a download source (validated), nothing else.
import fs from 'node:fs';
import { SourceError } from './source.js';
import { hasVariant } from './manifest.js';

export const STATE_CHANNEL = 'runtime:state';

export function requireVariant(manifest, variant) {
  if (!hasVariant(manifest, variant)) throw new Error('Unknown runtime variant.');
  return variant;
}

// A variant, or nothing (the manager then uses its target or the recommendation)
function optionalVariant(manifest, variant) {
  return variant === undefined || variant === null ? undefined : requireVariant(manifest, variant);
}

export function registerRuntimeIpc({ handleTrusted, manager, getWindow, shell, clipboard }) {
  const manifest = manager.manifest;

  handleTrusted('runtime:getState', () => manager.getState());
  handleTrusted('runtime:install', (_event, variant) => manager.install(requireVariant(manifest, variant)));
  handleTrusted('runtime:cancel', () => manager.cancel());
  handleTrusted('runtime:retry', () => manager.retry());
  handleTrusted('runtime:useLocalFiles', (_event, variant) => manager.useLocalFiles(optionalVariant(manifest, variant)));
  handleTrusted('runtime:repair', () => manager.repair());
  handleTrusted('runtime:switchVariant', (_event, variant) => manager.switchVariant(requireVariant(manifest, variant)));
  handleTrusted('runtime:removeUnused', () => manager.removeUnused());
  handleTrusted('runtime:restartBackend', () => manager.restartBackend());

  handleTrusted('runtime:openLogFolder', async () => {
    const folder = manager.openLogFolderPath();
    if (!folder) return { success: false };
    try {
      await fs.promises.mkdir(folder, { recursive: true });
    } catch {
      return { success: false };
    }
    return { success: (await shell.openPath(folder)) === '' };
  });

  // Only the page the manifest names
  handleTrusted('runtime:openDownloadPage', async () => {
    if (!manifest) return { success: false };
    await shell.openExternal(manifest.releasePage);
    return { success: true };
  });

  handleTrusted('runtime:copyLinks', (_event, variant) => {
    const links = manager.copyLinks(optionalVariant(manifest, variant));
    if (links.length === 0) return { success: false, count: 0 };
    clipboard.writeText(links.join('\n'));
    return { success: true, count: links.length };
  });

  handleTrusted('runtime:getDownloadSource', () => manager.getDownloadSource());
  handleTrusted('runtime:setDownloadSource', (_event, choice) => {
    try {
      return { success: true, downloadSource: manager.setDownloadSource(choice) };
    } catch (error) {
      // a code the page translates, plus the English reason for the log
      if (error instanceof SourceError) return { success: false, error: 'invalid_url', detail: error.message };
      throw error;
    }
  });

  // main -> renderer, on every change (progress is throttled by the manager)
  return manager.subscribe((state) => {
    const win = getWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(STATE_CHANNEL, state);
  });
}
