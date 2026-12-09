import { useMemo } from 'react';
import { useLatestJson } from './useLatestJson';

const NONE = Object.freeze([]);

/**
 * The characters of GET /characters/list, loaded while `enabled` and again on `reload()`. `available` is false when
 * finding characters is not ready (the lists are then empty). `onLoaded(characters)` runs after every load.
 */
export function useCharacterList({ enabled, onLoaded }) {
  const { data, status, message, reload } = useLatestJson(
    '/characters/list',
    enabled,
    (answer) => onLoaded?.(Array.isArray(answer?.characters) ? answer.characters : NONE)
  );
  return useMemo(() => ({
    characters: Array.isArray(data?.characters) ? data.characters : NONE,
    series: Array.isArray(data?.series) ? data.series : NONE,
    allSeries: Array.isArray(data?.all_series) ? data.all_series : NONE,
    available: data ? data.available !== false : true,
    loaded: data !== null,
    status,
    message,
    reload,
  }), [data, status, message, reload]);
}
