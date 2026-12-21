// The renderer's side of the updater. Every handler goes through handleTrusted (main.js), so only our own
// page can call it. The renderer supplies nothing: whatever arguments it sends are ignored, so it can
// never choose a file, an address or a version.
export const STATE_CHANNEL = 'updates:state';

export function registerUpdatesIpc({ handleTrusted, updater, getWindow }) {
  handleTrusted('updates:getState', () => updater.getState());
  handleTrusted('updates:check', () => updater.check());
  handleTrusted('updates:download', () => updater.download());
  handleTrusted('updates:cancel', () => updater.cancel());
  handleTrusted('updates:install', () => updater.install());
  handleTrusted('updates:openReleasePage', async () => ({ success: await updater.openReleasePage() }));

  // main -> renderer, on every change (progress is throttled by the updater)
  return updater.subscribe((state) => {
    const win = getWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(STATE_CHANNEL, state);
  });
}
