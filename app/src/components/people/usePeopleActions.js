import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { undoChange } from './peopleRequests';
import { useFailureText } from './peopleText';

/**
 * How every change to the people is made: it shows at once, is put back when the server refuses it, and offers Undo.
 *  `run({ send, apply, message, failed, undone })`
 *   - `send()`: the request (of peopleRequests)
 *   - `apply()`: changes what is shown before the answer, and returns a function that puts it back
 *   - `message(data)`: the sentence of the toast when it worked; with an `undo` token in the answer it has Undo
 *     (or several tokens, oldest first, as inBatches answers)
 *   - `failed(result)`: a refusal; answer true when it was dealt with (else it becomes an error toast)
 *   - `undone()`: the Undo of the toast worked
 * `version` goes up when what is shown should be loaded again: when no change is waiting for its answer any more, and
 * after an Undo. `refresh()` makes it go up too. `onChanged()` runs after every change the server made. An Undo still
 * works after the window has closed.
 */
export function usePeopleActions({ setToast, onChanged }) {
  const { t } = useTranslation('people');
  const failureText = useFailureText();
  const [version, setVersion] = useState(0);
  const pendingRef = useRef(0);
  const toastRef = useRef(setToast);
  const changedRef = useRef(onChanged);
  useEffect(() => {
    toastRef.current = setToast;
    changedRef.current = onChanged;
  });

  const refresh = useCallback(() => setVersion((value) => value + 1), []);

  const undo = useCallback(async (tokens, undone) => {
    let result;
    // The newest first: each one puts back what it replaced
    for (const token of [tokens].flat().reverse()) {
      result = await undoChange(token);
      if (!result.ok) break;
    }
    if (result.ok) {
      undone?.();
      toastRef.current?.({ message: t('undo.done'), type: 'success' });
      changedRef.current?.();
    } else {
      // 'changed': a later change touched the same faces; 'not_found': the server no longer knows the token
      const tooLate = result.code === 'changed' || result.code === 'not_found';
      toastRef.current?.({ message: tooLate ? t('undo.tooLate') : failureText(result), type: 'error' });
    }
    refresh();
  }, [t, failureText, refresh]);

  const run = useCallback(async ({ send, apply, message, failed, undone }) => {
    const restore = apply?.();
    pendingRef.current += 1;
    const result = await send();
    pendingRef.current -= 1;
    if (result.ok) {
      const token = result.data?.undo;
      toastRef.current?.({
        message: message(result.data),
        type: 'success',
        ...(token ? { action: { label: t('undo.button'), onClick: () => undo(token, undone) } } : {}),
      });
      changedRef.current?.();
    } else {
      restore?.();
      if (!failed?.(result)) toastRef.current?.({ message: failureText(result), type: 'error' });
    }
    if (pendingRef.current === 0) refresh();
    return result;
  }, [t, failureText, undo, refresh]);

  return { run, version, refresh };
}
