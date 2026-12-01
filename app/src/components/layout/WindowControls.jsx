import { Minus, Square, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

// The minimise, maximise and close buttons of the frameless Windows app window. The title bar and the
// runtime screens (which show before the app, so before there is a session) both use them. Render it only
// where `window.electronAPI` exists; the buttons call the Electron window and do nothing without it.
export const WindowControls = () => {
  const { t } = useTranslation('settings');

  return (
    <>
      <button
        onClick={() => window.electronAPI?.minimize()}
        className="h-full px-4 flex items-center justify-center text-neutral-500 hover:bg-gray-100 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-white transition-colors"
        title={t('titleBar.minimize')}
      >
        <Minus className="w-3.5 h-3.5" />
      </button>
      <button
        onClick={() => window.electronAPI?.maximize()}
        className="h-full px-4 flex items-center justify-center text-neutral-500 hover:bg-gray-100 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-white transition-colors"
        title={t('titleBar.maximize')}
      >
        <Square className="w-3 h-3" />
      </button>
      <button
        onClick={() => window.electronAPI?.close()}
        className="h-full px-4 flex items-center justify-center text-neutral-500 hover:bg-rose-600 hover:text-white dark:text-neutral-400 dark:hover:bg-rose-600 dark:hover:text-white transition-colors"
        title={t('common:close')}
      >
        <X className="w-4 h-4" />
      </button>
    </>
  );
};
