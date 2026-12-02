import { BackendStoppedScreen } from './BackendStoppedScreen';
import { RuntimeLoadingScreen, RuntimeSetupScreen } from './RuntimeSetupScreen';
import { useRuntimeState } from './useRuntimeState';

function ActiveRuntimeGate({ api, children }) {
  const state = useRuntimeState(api);

  if (!state || state.phase === 'checking') return <RuntimeLoadingScreen />;
  // During a variant switch the old engine keeps running: the app stays on screen while the new pack downloads.
  if (state.phase === 'running' || state.backendRunning === true) return children;
  if (state.phase === 'backend-exited') return <BackendStoppedScreen state={state} api={api} />;
  return <RuntimeSetupScreen state={state} api={api} />;
}

// Wraps the session gate and the app. The packaged Windows app has no Python packages until its runtime pack
// is installed (app/electron/runtime), so the app only shows once the main process reports the phase
// `running` (or still runs its old engine during a variant switch). A browser, the dev page and the tests have no `electronAPI.runtime`: the children render
// directly, with no state and no extra render.
export function RuntimeGate({ children }) {
  const api = window.electronAPI?.runtime;
  return api ? <ActiveRuntimeGate api={api}>{children}</ActiveRuntimeGate> : children;
}
