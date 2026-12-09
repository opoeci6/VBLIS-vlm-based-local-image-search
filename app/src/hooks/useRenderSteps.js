import { useEffect, useState } from 'react';

// A long list is drawn in steps: this many at first, this many more each time the sentinel below it comes near.
export const RENDER_STEP = 120;

/**
 * How many of `total` items to draw now. `resetKey` changing starts again from the first step. Put the returned
 * `sentinelRef` on an element under the list, shown only while `hasMore`. Without IntersectionObserver (an old
 * browser, tests) everything is drawn at once.
 */
export function useRenderSteps(total, resetKey, step = RENDER_STEP) {
  const supported = typeof IntersectionObserver !== 'undefined';
  const [limit, setLimit] = useState(step);
  const [seenKey, setSeenKey] = useState(resetKey);
  if (seenKey !== resetKey) {
    setSeenKey(resetKey);
    setLimit(step);
  }
  const [sentinel, setSentinel] = useState(null);
  const hasMore = supported && limit < total;

  // A new observer reports the sentinel's state at once, so a tall window keeps asking until it is full.
  useEffect(() => {
    if (!hasMore || !sentinel) return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setLimit((previous) => previous + step);
    }, { rootMargin: '600px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, sentinel, limit, step]);

  return { limit: supported ? limit : Infinity, hasMore, sentinelRef: setSentinel };
}
