// Whether the system asks for less motion. Read when it is needed, not once: the user can change the setting while
// the app runs.
export const prefersReducedMotion = () => (
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true
);
