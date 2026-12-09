import { useCallback, useEffect, useRef, useState } from 'react';
import { requestJson } from '../utils/serverRequest';

const INITIAL = Object.freeze({ data: null, status: 'idle', message: '' });

/**
 * GET `path` while `enabled`: when it turns on, and again on every `reload()`. The last good `data` stays on screen
 * while a reload runs or fails. `status` is idle, loading, ready or failed (`message` is the failure's sentence).
 * Only the newest answer counts: one that arrives after an older request was answered, or after `enabled` turned off
 * or the component unmounted, is dropped. `onData(data)` runs for every answer that is used.
 */
export function useLatestJson(path, enabled = true, onData) {
  const [state, setState] = useState(INITIAL);
  const startedRef = useRef(0); // number of the last request started
  const usedRef = useRef(0); // number of the last answer used
  const activeRef = useRef(false);
  const eraRef = useRef(0); // changes when the loader stops, so that answers in flight are dropped
  const onDataRef = useRef(onData);
  useEffect(() => {
    onDataRef.current = onData;
  });

  const reload = useCallback(async () => {
    if (!activeRef.current) return;
    startedRef.current += 1;
    const number = startedRef.current;
    const era = eraRef.current;
    setState((previous) => (previous.status === 'loading' ? previous : { ...previous, status: 'loading' }));
    const result = await requestJson('GET', path);
    if (era !== eraRef.current || number < usedRef.current) return;
    usedRef.current = number;
    if (result.ok) {
      setState({ data: result.data, status: 'ready', message: '' });
      onDataRef.current?.(result.data);
    } else {
      setState((previous) => ({ ...previous, status: 'failed', message: result.message }));
    }
  }, [path]);

  useEffect(() => {
    if (!enabled) return undefined;
    activeRef.current = true;
    reload();
    return () => {
      activeRef.current = false;
      eraRef.current += 1;
    };
  }, [enabled, reload]);

  return { ...state, reload };
}
