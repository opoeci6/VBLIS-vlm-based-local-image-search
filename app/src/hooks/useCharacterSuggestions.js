import { useEffect, useState } from 'react';
import { API_BASE } from '../config';
import { apiFetch } from '../utils/api';

const NO_SUGGESTIONS = Object.freeze([]);
const IDLE = Object.freeze({ suggestions: NO_SUGGESTIONS, forQuery: '', loading: false });

// The anime characters whose name matches `query`: [{ id, en, zh, name, own, series, count, exact }], best first.
// `all` also finds characters without pictures (to add one by hand). Throws when the request fails.
export async function fetchCharacterSuggestions(query, { all = false, limit = 8, signal } = {}) {
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  if (all) params.set('all', '1');
  const res = await apiFetch(`${API_BASE}/characters/suggest?${params}`, signal ? { signal } : undefined);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return Array.isArray(data?.suggestions) ? data.suggestions : NO_SUGGESTIONS;
}

// The suggestions for what is being typed, after a short pause. `forQuery` is the (trimmed) text they belong to:
// older ones stay while new ones load, so a list does not flicker at every key. Nothing is asked while `enabled`
// is false or the text is empty. A failed request counts as no suggestions: they must never get in the way.
export const useCharacterSuggestions = (query, { enabled = true, all = false, limit = 8, delay = 120 } = {}) => {
  const [state, setState] = useState(IDLE);
  const text = enabled ? String(query ?? '').trim() : '';

  useEffect(() => {
    if (!text) {
      setState(IDLE);
      return undefined;
    }
    const controller = new AbortController();
    setState(prev => (prev.loading ? prev : { ...prev, loading: true }));
    const timer = setTimeout(async () => {
      let suggestions = NO_SUGGESTIONS;
      try {
        suggestions = await fetchCharacterSuggestions(text, { all, limit, signal: controller.signal });
      } catch { /* aborted, or the backend could not answer */ }
      if (!controller.signal.aborted) setState({ suggestions, forQuery: text, loading: false });
    }, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [text, all, limit, delay]);

  return state;
};
