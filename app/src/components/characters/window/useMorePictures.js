import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchMore } from './characterRequests';

// Pictures asked for at a time
export const PAGE_SIZE = 60;

const NONE = Object.freeze([]);
const INITIAL = Object.freeze({ loaded: false, status: 'idle', message: '', count: 0, dismissed: 0, pictures: NONE });

/**
 * The pictures of "May show more characters" (GET /characters/more), 60 at a time: loaded while `enabled` (the section
 * is open) and again when `refresh` (a number) goes up, then as many as are shown, replacing the grid without clearing
 * it. `count` is the pictures listed in all, `dismissed` those marked as having no one else. `status` is idle, loading,
 * ready or failed (the last good data stays on screen meanwhile), `more` the state of `loadMore()`: idle, loading or
 * failed. `reload()` loads again, `patch(path, changes)` changes one picture in place (`changes`: an object, or a
 * function of the picture that answers one), `remove(path, totals)` takes
 * one out (`totals`: { count, dismissed } as the server answered). Only the newest load counts: an answer that
 * arrives after the grid was replaced, or after `enabled` turned off, is dropped.
 */
export function useMorePictures(enabled, refresh) {
  const [state, setState] = useState(INITIAL);
  const [more, setMore] = useState('idle');
  const epochRef = useRef(0); // goes up when a load starts or stops, so that answers in flight are dropped
  const askingRef = useRef(false);
  const picturesRef = useRef(state.pictures);
  useEffect(() => {
    picturesRef.current = state.pictures;
  });

  // Asks for pages from the start until `wanted` pictures are there, then puts them in place of the grid.
  const load = useCallback(async (wanted) => {
    epochRef.current += 1;
    const epoch = epochRef.current;
    askingRef.current = false;
    setMore('idle');
    setState((previous) => (previous.status === 'loading' ? previous : { ...previous, status: 'loading' }));
    const known = new Set();
    const found = [];
    let count = 0;
    let dismissed = 0;
    for (;;) {
      const result = await fetchMore(found.length, PAGE_SIZE);
      if (epoch !== epochRef.current) return;
      const pictures = Array.isArray(result.data?.pictures) ? result.data.pictures : null;
      if (!result.ok || !pictures) {
        setState((previous) => ({ ...previous, status: 'failed', message: result.message ?? '' }));
        return;
      }
      for (const picture of pictures) {
        if (!known.has(picture.path)) {
          known.add(picture.path);
          found.push(picture);
        }
      }
      count = Number(result.data.count) || 0;
      dismissed = Number(result.data.dismissed) || 0;
      if (pictures.length === 0 || found.length >= wanted || found.length >= count) break;
    }
    setState({ loaded: true, status: 'ready', message: '', count, dismissed, pictures: found });
  }, []);

  const reload = useCallback(() => load(Math.max(picturesRef.current.length, PAGE_SIZE)), [load]);

  useEffect(() => {
    if (!enabled) return undefined;
    load(PAGE_SIZE);
    return () => {
      epochRef.current += 1;
      askingRef.current = false;
    };
  }, [enabled, load]);

  const handledRef = useRef(refresh);
  useEffect(() => {
    if (handledRef.current === refresh) return;
    handledRef.current = refresh;
    if (enabled) reload();
  }, [refresh, enabled, reload]);

  const loadMore = useCallback(async () => {
    if (askingRef.current) return;
    askingRef.current = true;
    const epoch = epochRef.current;
    setMore('loading');
    const result = await fetchMore(picturesRef.current.length, PAGE_SIZE);
    if (epoch !== epochRef.current) return;
    askingRef.current = false;
    const pictures = Array.isArray(result.data?.pictures) ? result.data.pictures : null;
    if (!result.ok || !pictures) {
      setMore('failed');
      return;
    }
    setState((previous) => {
      const shown = new Set(previous.pictures.map((picture) => picture.path));
      const added = pictures.filter((picture) => !shown.has(picture.path));
      const all = [...previous.pictures, ...added];
      // Nothing came: the count was too high, and there is nothing more to ask for
      const count = pictures.length === 0 ? all.length : Number(result.data.count) || 0;
      return { ...previous, count, dismissed: Number(result.data.dismissed) || 0, pictures: all };
    });
    setMore('idle');
  }, []);

  const patch = useCallback((path, changes) => setState((previous) => ({
    ...previous,
    pictures: previous.pictures.map((picture) => (
      picture.path === path ? { ...picture, ...(typeof changes === 'function' ? changes(picture) : changes) } : picture
    )),
  })), []);

  const remove = useCallback((path, totals) => setState((previous) => ({
    ...previous,
    count: Number.isFinite(totals?.count) ? totals.count : Math.max(0, previous.count - 1),
    dismissed: Number.isFinite(totals?.dismissed) ? totals.dismissed : previous.dismissed + 1,
    pictures: previous.pictures.filter((picture) => picture.path !== path),
  })), []);

  return { ...state, more, reload, loadMore, patch, remove };
}
