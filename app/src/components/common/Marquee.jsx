import { useLayoutEffect, useRef, useState } from 'react';
import { cn } from '../../utils/cn';
import { prefersReducedMotion } from '../../utils/reducedMotion';

/**
 * One line of text that ends in "…" when it does not fit. While `active` (see useMarqueeActive) and the line
 * overflows, it scrolls to its end, waits, and scrolls back (`.marquee-run` in index.css); otherwise nothing moves.
 * Never moves when the system asks for less motion: the card that holds it then puts the full text in a `title`.
 */
export function Marquee({ text, active, className }) {
  const ref = useRef(null);
  const [shift, setShift] = useState(0);
  // Measured when it becomes active, before the next paint, so the first frame is already the moving one.
  useLayoutEffect(() => {
    const element = ref.current;
    setShift(active && element && !prefersReducedMotion() ? Math.max(0, element.scrollWidth - element.clientWidth) : 0);
  }, [active, text]);
  const moving = shift > 0;
  return (
    <span ref={ref} className={cn('block min-w-0', moving ? 'overflow-hidden whitespace-nowrap' : 'truncate', className)}>
      <span
        className={moving ? 'marquee-run inline-block' : undefined}
        style={moving ? { '--marquee-shift': `-${shift + 2}px`, animationDuration: `${(1.6 + shift / 40).toFixed(1)}s` } : undefined}
      >
        {text}
      </span>
    </span>
  );
}
