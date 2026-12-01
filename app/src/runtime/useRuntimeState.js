import { useEffect, useState } from 'react';

// The runtime state of the Windows app (see app/electron/runtime): null until the first answer arrives.
// `api` is `window.electronAPI.runtime`. The subscription starts first, so a state pushed while getState
// is still pending wins over the older answer. A failed read leaves the state at null.
export const useRuntimeState = (api) => {
  const [state, setState] = useState(null);

  useEffect(() => {
    let active = true;
    const unsubscribe = api.onState((next) => {
      if (active) setState(next);
    });
    Promise.resolve(api.getState()).then(
      (first) => {
        if (active && first) setState((current) => current ?? first);
      },
      () => { /* the next pushed state fills it in */ },
    );
    return () => {
      active = false;
      if (typeof unsubscribe === 'function') unsubscribe();
    };
  }, [api]);

  return state;
};
