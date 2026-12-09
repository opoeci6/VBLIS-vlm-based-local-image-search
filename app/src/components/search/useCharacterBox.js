import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { fetchCharacterSuggestions, useCharacterSuggestions } from '../../hooks/useCharacterSuggestions';
import { useEscapeKey } from '../../hooks/useEscapeKey';

// Rows of the list under the box.
export const MAX_SUGGESTION_ROWS = 6;
// How long Enter waits for the backend to say whether the text is exactly one character's name.
export const EXACT_WAIT_MS = 400;

// The one suggestion that is exactly the typed text, or null (none, or several: then it is a text search).
const exactOf = (suggestions) => {
  const exact = suggestions.filter(suggestion => suggestion.exact === true);
  return exact.length === 1 ? exact[0] : null;
};

// Asks the backend for the exact name of `text`, and gives up after EXACT_WAIT_MS or on any error (null).
async function findExact(text) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve([]);
    }, EXACT_WAIT_MS);
  });
  try {
    const request = fetchCharacterSuggestions(text, { limit: 8, signal: controller.signal }).catch(() => []);
    return exactOf(await Promise.race([request, timeout]));
  } finally {
    clearTimeout(timer);
  }
}

// The character part of the search box: the suggestions under it (an ARIA combobox), the keys, and what Enter and
// the Search button do with a text that is exactly one character's name. Inert while `ready` is false: no request,
// no state change, nothing for the box to show.
//
//   query, characters   the text in the box and the chips (toCharacterEntry entries)
//   onPick(character)   a suggestion was chosen
//   onExact(character, text)  Enter on a text that is exactly one name
//   onRemoveCharacter(id)     Backspace in an empty box
//   onSubmitText(event) an ordinary text search (or the library for an empty box)
export function useCharacterBox({ ready, query, characters, onPick, onExact, onRemoveCharacter, onSubmitText }) {
  const listId = useId();
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  // True once the user typed: only typed text is looked up, not text the app put in the box.
  const [typing, setTyping] = useState(false);
  const [activeId, setActiveId] = useState(null);

  const text = query.trim();
  const { suggestions, forQuery } = useCharacterSuggestions(query, { enabled: ready && typing });
  const chosen = useMemo(() => new Set(characters.map(entry => entry.id)), [characters]);
  const rows = useMemo(
    () => suggestions.filter(suggestion => !chosen.has(suggestion.id)).slice(0, MAX_SUGGESTION_ROWS),
    [suggestions, chosen]
  );
  const open = ready && focused && !dismissed && text !== '' && rows.length > 0;
  const activeIndex = open ? rows.findIndex(row => row.id === activeId) : -1;

  const latest = useRef(null);
  latest.current = { query, suggestions, forQuery, onPick, onExact, onSubmitText, onRemoveCharacter, characters };

  // Esc closes the list and nothing else (it is the top of the stack while it is open).
  const closeList = useCallback(() => {
    setDismissed(true);
    setActiveId(null);
  }, []);
  useEscapeKey(open, closeList);

  // A later submit makes an earlier one that is still waiting for the backend void.
  const submitToken = useRef(0);
  useEffect(() => () => { submitToken.current += 1; }, []);

  const pick = useCallback((character) => {
    submitToken.current += 1;
    setActiveId(null);
    setTyping(false);
    latest.current.onPick(character);
  }, []);

  // Called with every edit of the text.
  const typed = useCallback(() => {
    if (!ready) return;
    setTyping(true);
    setDismissed(false);
    setActiveId(null);
  }, [ready]);

  const onKeyDown = (event) => {
    if (!ready) return;
    // An IME uses Enter, the arrows and Esc to build its text: leave them alone.
    if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
    const { key } = event;
    if ((key === 'ArrowDown' || key === 'ArrowUp') && text !== '' && rows.length > 0) {
      event.preventDefault();
      if (!open) {
        setDismissed(false);
        return;
      }
      const step = key === 'ArrowDown' ? 1 : -1;
      const next = activeIndex < 0 ? (step === 1 ? 0 : rows.length - 1) : (activeIndex + step + rows.length) % rows.length;
      setActiveId(rows[next].id);
    } else if (key === 'Enter') {
      if (open && activeIndex >= 0) {
        event.preventDefault();
        pick(rows[activeIndex]);
      }
    } else if (key === 'Backspace' && query === '' && characters.length > 0 && !event.repeat) {
      event.preventDefault();
      onRemoveCharacter(characters[characters.length - 1].id);
    }
  };

  // The form's submit (Enter, or the Search button). A text that is exactly one character's name shows that
  // character; anything else (no match, several, no answer in time) is the ordinary search.
  const onSubmit = (event) => {
    event.preventDefault();
    const token = ++submitToken.current;
    const typedText = latest.current.query.trim();
    if (!typedText) {
      latest.current.onSubmitText(event);
      return;
    }
    const decide = (character) => {
      // Superseded by another submit or a pick, or the text changed while waiting: the user is not done.
      if (token !== submitToken.current || latest.current.query.trim() !== typedText) return;
      setTyping(false);
      if (character) latest.current.onExact(character, typedText);
      else latest.current.onSubmitText(event);
    };
    const { suggestions: loaded, forQuery: loadedFor } = latest.current;
    if (loadedFor === typedText) {
      decide(exactOf(loaded));
      return;
    }
    findExact(typedText).then(decide);
  };

  const inputProps = ready
    ? {
      role: 'combobox',
      'aria-autocomplete': 'list',
      'aria-expanded': open,
      'aria-controls': open ? listId : undefined,
      'aria-activedescendant': open && activeIndex >= 0 ? `${listId}-option-${activeIndex}` : undefined,
      autoComplete: 'off',
      onKeyDown,
      onFocus: () => setFocused(true),
      onBlur: () => setFocused(false),
    }
    : {};

  return { listId, rows, open, activeIndex, inputProps, typed, pick, onSubmit };
}
