import { useEffect, useId, useRef, useState } from 'react';
import { useBackToClose } from '../../hooks/useBackToClose';
import { useEscapeKey } from '../../hooks/useEscapeKey';

/**
 * A question laid over the right part of the window. Esc, Back and a click beside it call `onClose`; the focus goes
 * back to where it was. `title` names it; `role`: 'alertdialog' for a yes or no.
 */
export function PeoplePanel({ title, role = 'dialog', onClose, children }) {
  const titleId = useId();
  // Taken while drawing: a field or button of the panel takes the focus before any effect runs
  const [opener] = useState(() => document.activeElement);
  const panelRef = useRef(null);
  useEscapeKey(true, onClose);
  useBackToClose(true, onClose);

  useEffect(() => {
    const panel = panelRef.current;
    return () => {
      // Only when the panel is gone: StrictMode runs this once while it stays, and the field must keep the focus
      if (!panel.isConnected && opener?.isConnected) opener.focus?.();
    };
  }, [opener]);

  return (
    <div
      ref={panelRef}
      className="absolute inset-0 z-20 flex items-center justify-center bg-black/40 p-4 dark:bg-black/60"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role={role}
        aria-labelledby={titleId}
        className="custom-scrollbar flex max-h-full w-full max-w-md flex-col gap-3 overflow-y-auto rounded-2xl border border-gray-200 bg-white p-4 shadow-2xl dark:border-neutral-700 dark:bg-neutral-900"
      >
        <h4 id={titleId} className="break-words font-bold text-neutral-900 dark:text-white">{title}</h4>
        {children}
      </div>
    </div>
  );
}
