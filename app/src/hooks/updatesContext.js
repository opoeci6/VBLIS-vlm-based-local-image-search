import { createContext, useContext } from 'react';
import { DISABLED_STATE } from './useAppUpdates';

// What App's useAppUpdates() returns, handed down to Settings without threading props through SettingsModal.
// Without a provider (a test that renders a section alone) the updates are disabled.
export const DISABLED_UPDATES = Object.freeze({
  enabled: false,
  state: DISABLED_STATE,
  schedule: 'ask',
  setSchedule: () => {},
  check: async () => {},
  install: async () => {},
  openReleasePage: async () => {}
});

export const UpdatesContext = createContext(DISABLED_UPDATES);

export const useUpdates = () => useContext(UpdatesContext);
