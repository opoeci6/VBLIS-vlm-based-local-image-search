import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useBackdropDismiss } from '../../hooks/useBackdropDismiss';
import { useSession } from '../../session/sessionContext';
import { cn } from '../../utils/cn';

/**
 * The frame of a large window: the blurred backdrop, the dialog, its close button, the navigation column on the
 * left (hidden on narrow screens) and the content column. A click on the backdrop closes the window; Esc and Back
 * are left to the window, which may have inner pages to step back through first.
 *  - `title`: the name of the dialog and the heading of the navigation column; `icon`: the icon of that heading
 *  - `nav`: what the navigation column holds below the heading
 *  - `children`: the content column; it is positioned, so panels can lie over it
 */
export function WindowShell({ title, icon: Icon, onClose, nav, children }) {
  const { t } = useTranslation('common');
  const { mode } = useSession();
  const backdropDismiss = useBackdropDismiss(onClose);

  return (
    <div
      className={cn(
        'app-overlay fixed inset-0 z-[65] flex items-stretch justify-center bg-black/40 dark:bg-black/60 backdrop-blur-sm sm:items-center sm:p-4',
        // The Windows app's title bar (32 px, always on top) would cover the top of a narrow window: start below it.
        mode !== 'network' && 'top-8'
      )}
      {...backdropDismiss}
    >
      <div
        role="dialog"
        aria-label={title}
        className="relative flex h-dvh max-h-full w-full max-w-full flex-col overflow-hidden border-gray-200 bg-white pt-safe pb-safe px-safe shadow-2xl animate-in fade-in zoom-in-95 duration-200 dark:border-neutral-800 dark:bg-neutral-900 sm:h-[min(50rem,92dvh)] sm:rounded-2xl sm:border sm:p-0 md:w-[min(1160px,calc(100vw-2rem))] md:flex-row"
      >
        <button
          type="button"
          onClick={onClose}
          aria-label={t('close')}
          title={t('close')}
          className="absolute right-[max(0.5rem,env(safe-area-inset-right))] top-[max(0.5rem,env(safe-area-inset-top))] z-30 flex h-10 w-10 items-center justify-center rounded-xl text-neutral-500 hover:bg-gray-100 hover:text-neutral-900 dark:hover:bg-neutral-800 dark:hover:text-white sm:right-2 sm:top-2"
        >
          <X className="h-5 w-5" aria-hidden="true" />
        </button>

        <nav className="hidden min-h-0 w-60 flex-shrink-0 flex-col border-r border-gray-200 p-4 pr-2 dark:border-neutral-800 md:flex">
          <h2 className="mb-4 flex items-center gap-2 text-xl font-bold text-neutral-900 dark:text-white">
            <Icon className="h-5 w-5 text-indigo-500 dark:text-indigo-400" aria-hidden="true" />
            {title}
          </h2>
          {nav}
        </nav>

        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {children}
        </div>
      </div>
    </div>
  );
}
