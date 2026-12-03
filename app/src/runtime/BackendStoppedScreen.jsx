import { useLayoutEffect, useRef, useState } from 'react';
import { AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { RuntimeShell } from './RuntimeShell';
import { errorText, formatExitCode } from './runtimeText';
import { errorClass, primaryButton, secondaryButton } from '../components/settings/serverUi';

const APP_CONTROL_CODES = ['python_missing', 'python_blocked', 'app_control_blocked'];

// Shown for the phase backend-exited: the engine process ended on its own. `state.exit` holds the exit code
// and the last lines of the log. Repair is the emphasised button when the packs did not pass their check
// (error code pack_invalid), Restart otherwise.
export function BackendStoppedScreen({ state, api }) {
  const { t } = useTranslation('runtime');
  const [failed, setFailed] = useState(false);
  const packInvalid = state.error?.code === 'pack_invalid';
  // Windows refused to start or load a file: Restart and Repair cannot help, so say what can
  const blocked = APP_CONTROL_CODES.includes(state.error?.code);
  const exit = state.exit;
  const lines = Array.isArray(exit?.logTail) ? exit.logTail : [];
  const logRef = useRef(null);

  // The newest lines are the useful ones: open the box scrolled to its end
  useLayoutEffect(() => {
    const box = logRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [exit?.logTail]);

  const run = async (action) => {
    setFailed(false);
    try {
      await action();
    } catch {
      setFailed(true);
    }
  };

  return (
    <RuntimeShell>
      <div className="space-y-5" data-testid="runtime-stopped">
        <div className="flex items-start gap-3">
          <AlertTriangle className="w-6 h-6 mt-0.5 flex-shrink-0 text-amber-500" aria-hidden="true" />
          <div className="space-y-1">
            <h1 className="text-xl font-bold text-neutral-900 dark:text-white">{t('stopped.title')}</h1>
            {exit && exit.code !== undefined && exit.code !== null && (
              <p className="text-sm text-neutral-600 dark:text-neutral-300">{t('stopped.exitCode', { code: formatExitCode(exit.code) })}</p>
            )}
            {packInvalid && <p className="text-sm text-amber-700 dark:text-amber-300">{t('stopped.repairHint')}</p>}
            {blocked && <p className="text-sm text-amber-700 dark:text-amber-300" data-testid="runtime-blocked">{errorText(t, state.error, state)}</p>}
          </div>
        </div>

        <div className="space-y-1.5">
          <h2 className="text-xs font-bold uppercase tracking-wider text-neutral-500 dark:text-neutral-400">{t('stopped.logTitle')}</h2>
          <pre
            ref={logRef}
            tabIndex={0}
            data-testid="runtime-log"
            className="max-h-72 overflow-auto custom-scrollbar rounded-xl border border-gray-200 dark:border-neutral-800 bg-gray-50 dark:bg-neutral-950 p-3 font-mono text-[11px] leading-relaxed text-neutral-700 dark:text-neutral-300 whitespace-pre-wrap break-all"
          >
            {lines.length > 0 ? lines.join('\n') : t('stopped.noLog')}
          </pre>
        </div>

        {failed && <p className={errorClass} role="alert">{t('stopped.actionFailed')}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={() => run(() => api.restartBackend())} className={packInvalid ? secondaryButton : primaryButton}>
            {t('stopped.restart')}
          </button>
          <button type="button" onClick={() => run(() => api.repair())} className={packInvalid ? primaryButton : secondaryButton}>
            {t('stopped.repair')}
          </button>
          <button type="button" onClick={() => run(() => api.openLogFolder())} className={secondaryButton}>
            {t('stopped.openLogs')}
          </button>
        </div>
      </div>
    </RuntimeShell>
  );
}
