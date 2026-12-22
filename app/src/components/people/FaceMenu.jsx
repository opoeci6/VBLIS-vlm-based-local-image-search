import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { MoreHorizontal } from 'lucide-react';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { cn } from '../../utils/cn';
import { FloatingList } from '../common/FloatingList';

/**
 * The "more" button of a face and its menu. `items`: [{ id, label, onSelect }]. The arrows, Home and End move in the
 * menu; Esc closes only the menu and goes back to the button; Tab and a click elsewhere close it.
 */
export function FaceMenu({ label, items, className }) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef(null);
  const listRef = useRef(null);
  const itemRefs = useRef([]);
  const id = useId();

  const close = useCallback(() => setOpen(false), []);
  const closeToButton = useCallback(() => {
    setOpen(false);
    buttonRef.current?.focus();
  }, []);
  useEscapeKey(open, closeToButton);

  useEffect(() => {
    if (!open) return undefined;
    // After the list has found its place: it is hidden until then, and a hidden item takes no focus
    const timer = setTimeout(() => itemRefs.current[0]?.focus({ preventScroll: true }), 0);
    const onMouseDown = (event) => {
      if (buttonRef.current?.contains(event.target) || listRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [open]);

  const onKeyDown = (event) => {
    const count = items.length;
    const index = itemRefs.current.indexOf(document.activeElement);
    let next;
    if (event.key === 'ArrowDown') next = (index + 1) % count;
    else if (event.key === 'ArrowUp') next = (index - 1 + count) % count;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = count - 1;
    else {
      if (event.key === 'Tab') closeToButton();
      return;
    }
    event.preventDefault();
    itemRefs.current[next]?.focus();
  };

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-label={label}
        title={label}
        onClick={() => setOpen((value) => !value)}
        className={cn(
          'absolute right-0.5 top-0.5 z-10 flex h-10 w-10 items-center justify-center rounded-lg bg-black/55 text-white transition-opacity hover:bg-black/75 focus-visible:opacity-100 sm:h-8 sm:w-8',
          open ? 'opacity-100' : 'opacity-0 group-hover/face:opacity-100 [@media(hover:none)]:opacity-100',
          className
        )}
      >
        <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
      </button>
      {open && (
        <FloatingList anchorRef={buttonRef} listRef={listRef} align="right" onDismiss={close} id={id} ariaLabel={label} role="menu">
          {items.map((item, index) => (
            <button
              key={item.id}
              ref={(element) => { itemRefs.current[index] = element; }}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onKeyDown={onKeyDown}
              onClick={() => {
                closeToButton();
                item.onSelect();
              }}
              className="flex min-h-10 w-full items-center rounded-lg px-3 py-1.5 text-left text-sm text-neutral-700 hover:bg-gray-100 focus:bg-gray-100 focus:outline-none dark:text-neutral-200 dark:hover:bg-neutral-800 dark:focus:bg-neutral-800"
            >
              {item.label}
            </button>
          ))}
        </FloatingList>
      )}
    </>
  );
}
