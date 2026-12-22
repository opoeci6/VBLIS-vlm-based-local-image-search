import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check } from 'lucide-react';
import { cn } from '../../utils/cn';

// The list of SelectMenu and SuggestInput, and of small menus (`role`): a portal with a fixed position, so that no
// overflow-hidden parent cuts it off and no backdrop-blur parent (which would become its containing block) moves it.

const MARGIN = 8;
const GAP = 4;
// At most this share of the window's height
const MAX_SHARE = 0.6;
const MIN_ROOM = 96;

// The Terminal style is scoped to .terminal-theme, an element the body is outside of: the list goes into it.
const hostOf = (anchor) => anchor?.closest?.('.terminal-theme') ?? document.body;

// `maxHeight`: no taller than this many pixels; `sameWidth`: as wide as its anchor, else at least that wide
export function FloatingList({ anchorRef, listRef, align = 'left', maxHeight = Infinity, sameWidth = false, onDismiss, id, ariaLabel, role = 'listbox', className, children }) {
  const [place, setPlace] = useState(null);
  const dismissRef = useRef(onDismiss);
  useEffect(() => {
    dismissRef.current = onDismiss;
  });

  // Below the anchor, or above it when there is more room there. Measured before the first paint.
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    const list = listRef.current;
    if (!anchor || !list) return;
    const rect = anchor.getBoundingClientRect();
    const { innerHeight: height, innerWidth: width } = window;
    const below = height - rect.bottom - GAP - MARGIN;
    const above = rect.top - GAP - MARGIN;
    const tallest = Math.min(maxHeight, height * MAX_SHARE);
    const up = Math.min(list.scrollHeight, tallest) > below && above > below;
    // Distance of the aligned side from its side of the window; the list reaches the other side at most
    const inset = Math.max(MARGIN, align === 'right' ? width - rect.right : rect.left);
    setPlace({
      maxHeight: Math.min(tallest, Math.max(MIN_ROOM, up ? above : below)),
      minWidth: Math.min(rect.width, width - inset - MARGIN),
      maxWidth: Math.min(sameWidth ? rect.width : Infinity, width - inset - MARGIN),
      ...(up ? { bottom: height - rect.top + GAP } : { top: rect.bottom + GAP }),
      [align === 'right' ? 'right' : 'left']: inset,
    });
  }, [anchorRef, listRef, align, maxHeight, sameWidth]);

  // A fixed list does not follow its anchor: the page moving or changing size closes it.
  useEffect(() => {
    const dismiss = (event) => {
      if (event.type === 'scroll' && listRef.current?.contains(event.target)) return;
      dismissRef.current?.();
    };
    window.addEventListener('resize', dismiss);
    window.addEventListener('scroll', dismiss, true);
    return () => {
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('scroll', dismiss, true);
    };
  }, [listRef]);

  return createPortal(
    <div
      ref={listRef}
      id={id}
      role={role}
      aria-label={ariaLabel}
      style={place ?? { top: 0, left: 0, visibility: 'hidden' }}
      className={cn(
        'custom-scrollbar fixed z-[90] overflow-y-auto overscroll-contain rounded-xl border border-gray-200 bg-white p-1 text-neutral-900 shadow-2xl dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100',
        className
      )}
    >
      {children}
    </div>,
    hostOf(anchorRef.current)
  );
}

// One selectable row. `active` is the keyboard highlight, `selected` the current value. The mouse down is
// cancelled so the field that owns the list keeps the focus.
export const ListOption = ({ id, active, selected, compact, onChoose, onHover, hint, optionRef, children }) => (
  <div
    id={id}
    ref={optionRef}
    role="option"
    aria-selected={selected}
    data-active={active ? 'true' : undefined}
    onMouseDown={(event) => event.preventDefault()}
    onMouseEnter={onHover}
    onClick={onChoose}
    className={cn(
      'select-option flex min-h-10 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-base sm:min-h-8 sm:text-sm',
      compact && 'sm:text-xs',
      active && 'bg-gray-100 dark:bg-neutral-800',
      selected ? 'font-bold text-indigo-600 dark:text-indigo-400' : 'text-neutral-700 dark:text-neutral-300'
    )}
  >
    <span className="min-w-0 flex-1 truncate">{children}</span>
    {hint && <span className="flex-shrink-0 text-xs font-normal tabular-nums text-neutral-500 dark:text-neutral-400">{hint}</span>}
    {selected && <Check className="h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />}
  </div>
);

export const ListHeading = ({ children }) => (
  <div role="presentation" className="px-2.5 pb-1 pt-2.5 text-[11px] font-bold uppercase tracking-wider text-neutral-500 first:pt-1 dark:text-neutral-400">
    {children}
  </div>
);
