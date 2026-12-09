import { useState } from 'react';

// Focus from the keyboard (:focus-visible), not from a click. A browser without the selector counts as no.
const isKeyboardFocus = (target) => {
  try {
    return Boolean(target?.matches?.(':focus-visible'));
  } catch {
    return false;
  }
};

/**
 * Whether a card or row is "hot": the pointer is over it, or it has keyboard focus. Give `events` to its outer element
 * and `active` to the Marquees inside. A mouse click on the card's details button also focuses it, and that must not
 * make the names scroll, hence the :focus-visible test.
 */
export function useMarqueeActive() {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  return {
    active: hovered || focused,
    events: {
      onMouseEnter: () => setHovered(true),
      onMouseLeave: () => setHovered(false),
      onFocus: (event) => { if (isKeyboardFocus(event.target)) setFocused(true); },
      onBlur: () => setFocused(false),
    },
  };
}
