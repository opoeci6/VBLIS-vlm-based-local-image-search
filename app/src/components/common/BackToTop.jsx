import { useCallback, useEffect, useState } from 'react';
import { ArrowUp } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';
import { prefersReducedMotion } from '../../utils/reducedMotion';

// Fixed to the window's bottom-right corner. Below md the toast (bottom-centre, nearly full width) sits at the bottom,
// so the button stands above it there. z-30 keeps it under every panel, window, view and toast (z-40 and up).
export const PAGE_POSITION = 'fixed right-4 bottom-[calc(6rem+env(safe-area-inset-bottom,0px))] md:right-6 md:bottom-8 z-30';

// A round button that takes a long list of results back to its top. `scrollRef` is the ref of the scrolling element:
// the button shows once the element is scrolled further than its own height and hides again near the top.
// `onDone` runs after the scroll was started (the page uses it to focus the search box). `className` sets where the
// button stands; the default is the corner of the page.
export const BackToTop = ({ scrollRef, onDone, className = PAGE_POSITION }) => {
  const { t } = useTranslation('search');
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const element = scrollRef?.current;
    if (!element) return undefined;
    const update = () => setVisible(element.scrollTop > element.clientHeight);
    update();
    element.addEventListener('scroll', update, { passive: true });
    return () => element.removeEventListener('scroll', update);
  }, [scrollRef]);

  const goToTop = useCallback(() => {
    const element = scrollRef?.current;
    if (element) {
      if (typeof element.scrollTo === 'function') element.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      else element.scrollTop = 0;
    }
    onDone?.();
  }, [scrollRef, onDone]);

  if (!visible) return null;
  const label = t('backToTop');
  return (
    <button
      type="button"
      onClick={goToTop}
      aria-label={label}
      title={label}
      className={cn(
        'flex h-11 w-11 items-center justify-center rounded-full bg-indigo-600 text-white shadow-lg shadow-indigo-500/30 transition-all hover:bg-indigo-500 active:scale-95 cursor-pointer animate-in fade-in duration-200',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 focus-visible:ring-offset-white dark:focus-visible:ring-offset-neutral-950',
        className
      )}
    >
      <ArrowUp className="h-5 w-5" aria-hidden="true" />
    </button>
  );
};
