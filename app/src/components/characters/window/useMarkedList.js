import { useCallback, useEffect, useRef, useState } from 'react';
import { PAGE_SIZE } from './useMorePictures';

const NONE = Object.freeze([]);
const INITIAL = Object.freeze({ loaded: false, status: 'idle', message: '', count: 0, pictures: NONE });

/**
 * One list of the page of marked pictures, 60 at a time: loads the first page when it is mounted. `fetchPage(offset,
 * limit)` answers like requestJson with { count, pictures }. `status` is idle, loading, ready or failed (the pictures
 * already there stay on screen), `more` the state of `loadMore()`: idle, loading or failed. `reload()` loads the first
 * page again, `patch(path, changes)` changes one picture in place (`changes`: an object, or a function of the picture
 * that answers one), `remove(path)` takes one out. Only the newest load counts, and nothing is set after unmounting.
 */
export function useMarkedList(fetchPage) {
  const [state, setState] = useState(INITIAL);
  const [more, setMore] = useState('idle');
  const epochRef = useRef(0);
  const askingRef = useRef(false);
  const picturesRef = useRef(state.pictures);
  useEffect(() => {
    picturesRef.current = state.pictures;
  });
  const fetchRef = useRef(fetchPage);
  useEffect(() => {
    fetchRef.current = fetchPage;
  });

  const reload = useCallback(async () => {
    epochRef.current += 1;
    const epoch = epochRef.current;
    askingRef.current = false;
    setMore('idle');
    setState((previous) => (previous.status === 'loading' ? previous : { ...previous, status: 'loading' }));
    const result = await fetchRef.current(0, PAGE_SIZE);
    if (epoch !== epochRef.current) return;
    const pictures = Array.isArray(result.data?.pictures) ? result.data.pictures : null;
    if (!result.ok || !pictures) {
      setState((previous) => ({ ...previous, status: 'failed', message: result.message ?? '' }));
      return;
    }
    setState({ loaded: true, status: 'ready', message: '', count: Number(result.data.count) || 0, pictures });
  }, []);

  useEffect(() => {
    reload();
    return () => {
      epochRef.current += 1;
    };
  }, [reload]);

  const loadMore = useCallback(async () => {
    if (askingRef.current) return;
    askingRef.current = true;
    const epoch = epochRef.current;
    setMore('loading');
    const result = await fetchRef.current(picturesRef.current.length, PAGE_SIZE);
    if (epoch !== epochRef.current) return;
    askingRef.current = false;
    const pictures = Array.isArray(result.data?.pictures) ? result.data.pictures : null;
    if (!result.ok || !pictures) {
      setMore('failed');
      return;
    }
    setState((previous) => {
      const shown = new Set(previous.pictures.map((picture) => picture.path));
      const all = [...previous.pictures, ...pictures.filter((picture) => !shown.has(picture.path))];
      // Nothing came: the count was too high, and there is nothing more to ask for
      return { ...previous, count: pictures.length === 0 ? all.length : Number(result.data.count) || 0, pictures: all };
    });
    setMore('idle');
  }, []);

  const patch = useCallback((path, changes) => setState((previous) => ({
    ...previous,
    pictures: previous.pictures.map((picture) => (
      picture.path === path ? { ...picture, ...(typeof changes === 'function' ? changes(picture) : changes) } : picture
    )),
  })), []);

  const remove = useCallback((path) => setState((previous) => (
    previous.pictures.some((picture) => picture.path === path)
      ? { ...previous, count: Math.max(0, previous.count - 1), pictures: previous.pictures.filter((picture) => picture.path !== path) }
      : previous
  )), []);

  return { ...state, more, reload, loadMore, patch, remove };
}
