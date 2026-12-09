import { useMemo } from 'react';
import { useLatestJson } from './useLatestJson';

const NONE = Object.freeze([]);

/**
 * The groups of pictures that show a character VBLIS can't name (GET /characters/unknown): loaded while `enabled` (the
 * Unrecognized section is open) and again on `reload()`. `pictures` and `grouped` count pictures, `hidden` those the
 * user hid; each group is { id, count, pictures: [{ path, media_type }] }.
 */
export function useUnknownGroups(enabled) {
  const { data, status, message, reload } = useLatestJson('/characters/unknown', enabled);
  return useMemo(() => ({
    groups: Array.isArray(data?.groups) ? data.groups : NONE,
    pictures: Number(data?.pictures) || 0,
    grouped: Number(data?.grouped) || 0,
    hidden: Number(data?.hidden) || 0,
    loaded: data !== null,
    status,
    message,
    reload,
  }), [data, status, message, reload]);
}
