import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Busy } from '../characters/window/UnknownSection';
import { errorText, plainButton } from '../characters/window/windowStyles';

/**
 * Under a list of usePeoplePages (`pages`): asks for the next page when the end comes near, and offers a button after a
 * failure (or without IntersectionObserver). `failedText` says what could not be loaded.
 */
export function LoadMore({ pages, busyText, failedText }) {
  const { t } = useTranslation('people');
  const [sentinel, setSentinel] = useState(null);
  const observable = typeof IntersectionObserver !== 'undefined';
  const { next, more, loadMore } = pages;

  useEffect(() => {
    if (!observable || !sentinel || next === null || more !== 'idle') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMore();
    }, { rootMargin: '600px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [observable, sentinel, next, more, loadMore]);

  if (next === null) return null;
  if (more === 'loading') return <Busy>{busyText}</Busy>;
  if (more === 'idle' && observable) return <div ref={setSentinel} aria-hidden="true" className="h-px" />;
  return (
    <div role={more === 'failed' ? 'alert' : undefined} className="mt-4 flex flex-wrap items-center justify-center gap-3">
      {more === 'failed' && <p className={errorText}>{failedText}</p>}
      <button type="button" onClick={loadMore} className={plainButton}>
        {more === 'failed' ? t('common:retry') : t('person.more')}
      </button>
    </div>
  );
}
