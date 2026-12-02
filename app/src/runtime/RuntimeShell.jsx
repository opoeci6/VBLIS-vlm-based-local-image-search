import { Image as ImageIcon } from 'lucide-react';
import { WindowControls } from '../components/layout/WindowControls';
import { useThemePreferences } from '../hooks/useThemePreferences';
import { cn } from '../utils/cn';

// The page behind the runtime screens: the whole window, in the saved theme and style, with a draggable
// strip on top that holds the window buttons (the window is frameless, and these screens show before the
// app and its title bar exist). It does not need a session.
export function RuntimeShell({ children }) {
  const { uiTheme } = useThemePreferences();
  // The drag region and the window buttons belong to the Electron window.
  const hasWindowControls = Boolean(window.electronAPI);

  return (
    <div
      data-testid="runtime-shell"
      data-ui-theme={uiTheme}
      className={cn(
        'isolate h-dvh w-full flex flex-col font-sans',
        uiTheme === 'terminal' ? 'terminal-theme theme-terminal' : 'theme-modern bg-white dark:bg-neutral-950 text-neutral-900 dark:text-neutral-100'
      )}
    >
      <div
        data-testid="runtime-title-strip"
        className="h-8 w-full flex-shrink-0 flex items-center justify-between select-none border-b border-gray-200 dark:border-neutral-800"
      >
        <div className="flex-1 h-full flex items-center px-3" style={hasWindowControls ? { WebkitAppRegion: 'drag' } : undefined}>
          <span className="text-xs font-semibold text-neutral-500 dark:text-neutral-400 tracking-tight">VBLIS</span>
        </div>
        {hasWindowControls && (
          <div className="flex h-full items-center" style={{ WebkitAppRegion: 'no-drag' }}>
            <WindowControls />
          </div>
        )}
      </div>
      <main className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden custom-scrollbar">
        <div className="mx-auto w-full max-w-2xl px-4 sm:px-6 py-8">
          <div className="flex items-center gap-3 mb-6">
            <div className="icon-tile w-10 h-10 bg-indigo-50 dark:bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 rounded-xl flex items-center justify-center ring-1 ring-indigo-200 dark:ring-indigo-500/20 flex-shrink-0">
              <ImageIcon className="w-5 h-5" aria-hidden="true" />
            </div>
            <span className="text-2xl font-bold text-indigo-600 dark:text-indigo-400">VBLIS</span>
          </div>
          {children}
        </div>
      </main>
    </div>
  );
}
