import { createContext, useContext } from 'react';
import { DISABLED_STATE } from './useAppUpdates';

// What App's useAppUpdates() returns (plus showNotes, which opens the release notes window), handed down to Settings
// and the notes window without threading props through SettingsModal.
// Without a provider (a test that renders a section alone) the updates are disabled.
export const DISABLED_UPDATES = Object.freeze({
  enabled: false,
  state: DISABLED_STATE,
  schedule: 'ask',
  setSchedule: () => {},
  check: async () => {},
  install: async () => {},
  download: async () => {},
  cancel: async () => {},
  openReleasePage: async () => {},
  showNotes: () => {}
});

export const UpdatesContext = createContext(DISABLED_UPDATES);

export const useUpdates = () => useContext(UpdatesContext);
