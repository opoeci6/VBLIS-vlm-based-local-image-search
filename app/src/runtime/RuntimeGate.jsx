import { BackendStoppedScreen } from './BackendStoppedScreen';
import { RuntimeLoadingScreen, RuntimeSetupScreen } from './RuntimeSetupScreen';
import { RuntimeSwitchScreen } from './RuntimeSwitchScreen';
import { useRuntimeState } from './useRuntimeState';

function ActiveRuntimeGate({ api, children }) {
  const state = useRuntimeState(api);

  if (!state || state.phase === 'checking') return <RuntimeLoadingScreen />;

  // While the engine is replaced (state.switching) a full-window layer says so. The app stays mounted underneath
  // and keeps its state; it is inert, so the keyboard cannot reach it. A stopped or failed engine shows its screen.
  const switching = state.switching && state.phase !== 'backend-exited' && state.phase !== 'error' ? state.switching : null;
  // During a variant switch the old engine keeps running: the app stays on screen while the new pack downloads.
  const showApp = state.phase === 'running' || state.backendRunning === true || switching !== null;
  let screen = null;
  if (!showApp) screen = state.phase === 'backend-exited' ? <BackendStoppedScreen state={state} api={api} /> : <RuntimeSetupScreen state={state} api={api} />;

  // The wrapper has no effect on the layout (display: contents) and is the same element whether the layer shows or
  // not, so the children are not mounted again when it comes and goes.
  return (
    <>
      {showApp ? <div style={{ display: 'contents' }} inert={switching ? '' : undefined}>{children}</div> : screen}
      {switching && <RuntimeSwitchScreen switching={switching} />}
    </>
  );
}

// Wraps the session gate and the app. The packaged Windows app has no Python packages until its runtime pack
// is installed (app/electron/runtime), so the app only shows once the main process reports the phase
// `running` (or still runs its old engine during a variant switch). A browser, the dev page and the tests have no `electronAPI.runtime`: the children render
// directly, with no state and no extra render.
export function RuntimeGate({ children }) {
  const api = window.electronAPI?.runtime;
  return api ? <ActiveRuntimeGate api={api}>{children}</ActiveRuntimeGate> : children;
}
