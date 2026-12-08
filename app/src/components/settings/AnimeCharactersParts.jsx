import { useEffect, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { cn } from '../../utils/cn';
import { dangerButton, primaryButton, secondaryButton } from './serverUi';

// A question asked in place, like RuntimeSection's: the message, the button that does it and Cancel. Esc
// cancels (only this, not Settings), and the focus moves in: onto Cancel for something that deletes, so that a
// stray Enter does no harm, else onto the button that does it.
export function ConfirmBox({ message, children, confirmLabel, onConfirm, onCancel, busy = false, danger = false, testId }) {
  const { t } = useTranslation('common');
  const messageId = useId();
  const confirmRef = useRef(null);
  const cancelRef = useRef(null);
  useEscapeKey(true, onCancel);
  useEffect(() => {
    (danger ? cancelRef : confirmRef).current?.focus();
  }, [danger]);

  return (
    <div
      role="group"
      aria-labelledby={messageId}
      className="p-4 bg-gray-50 dark:bg-neutral-950/50 border border-amber-300 dark:border-amber-500/30 rounded-xl space-y-3"
      data-testid={testId}
    >
      <p id={messageId} className="text-sm font-semibold text-neutral-800 dark:text-neutral-200">{message}</p>
      {children}
      <div className="flex flex-wrap gap-2">
        <button ref={confirmRef} type="button" onClick={onConfirm} disabled={busy} className={danger ? dangerButton : primaryButton}>
          {confirmLabel}
        </button>
        <button ref={cancelRef} type="button" onClick={onCancel} disabled={busy} className={secondaryButton}>
          {t('cancel')}
        </button>
      </div>
    </div>
  );
}

// A bar that fills from 0 to 100 percent; `percent` null (the total is not known yet) shows a pulsing stub.
export function ProgressBar({ percent, label }) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(percent === null ? {} : { 'aria-valuenow': percent })}
      className="terminal-progress-track h-2.5 w-full overflow-hidden rounded-full bg-gray-200 dark:bg-neutral-800"
    >
      <div
        className={cn('terminal-progress-fill h-full rounded-full bg-indigo-600 transition-[width] duration-300', percent === null && 'w-1/3 animate-pulse')}
        style={percent === null ? undefined : { width: `${percent}%` }}
      />
    </div>
  );
}
