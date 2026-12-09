import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { cn } from '../../utils/cn';
import { FloatingList, ListHeading, ListOption } from './FloatingList';

// How long typed letters count as one word ("ar" finds "Arknights")
const TYPEAHEAD_MS = 700;

const isChoice = (option) => Boolean(option) && !option.heading;

// The next choice from `from` in direction `step` (1 or -1), without wrapping; -1 when there is none.
const stepFrom = (options, from, step) => {
  for (let index = from + step; index >= 0 && index < options.length; index += step) {
    if (isChoice(options[index])) return index;
  }
  return -1;
};

/**
 * A button that opens a list in the app's own look, in place of a native <select>. `options` are
 * { value, label, hint?, heading? }: a heading is a title of the next options and cannot be chosen; `hint` is a short
 * text at the end of the row (a count). `label` is a small caption inside the button, `ariaLabel` the name for a screen
 * reader when there is no visible caption. Keyboard: Enter, Space or the arrows open it; arrows, Home and End move;
 * letters jump; Enter or Space choose; Esc closes only the list; Tab leaves.
 */
export function SelectMenu({
  value,
  onChange,
  options,
  label,
  ariaLabel,
  icon: Icon,
  className,
  buttonClassName,
  align = 'left',
  disabled = false,
  placeholder,
  compact = false,
}) {
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const buttonRef = useRef(null);
  const listRef = useRef(null);
  const activeRef = useRef(null);
  const byKeyboardRef = useRef(false);
  const typedRef = useRef({ text: '', at: 0 });
  const spaceHandledRef = useRef(false);
  const id = useId();
  const optionId = (index) => `${id}-option-${index}`;

  const selectedIndex = options.findIndex((option) => !option.heading && String(option.value) === String(value));
  const selected = options[selectedIndex];

  const close = useCallback(() => setOpen(false), []);
  useEscapeKey(open, close);

  const openList = () => {
    if (disabled) return;
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : stepFrom(options, -1, 1));
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return undefined;
    const onMouseDown = (event) => {
      if (buttonRef.current?.contains(event.target) || listRef.current?.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, [open]);

  // The list opens on the chosen row; the arrow keys can leave the part on screen (the mouse cannot).
  useEffect(() => {
    if (!open) return;
    byKeyboardRef.current = false;
    activeRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);
  useEffect(() => {
    if (!open || !byKeyboardRef.current) return;
    byKeyboardRef.current = false;
    activeRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeIndex]);

  const choose = (index) => {
    const option = options[index];
    if (!isChoice(option)) return;
    onChange(option.value);
    setOpen(false);
  };

  const moveTo = (index) => {
    if (index < 0) return;
    byKeyboardRef.current = true;
    setActiveIndex(index);
  };

  // Letters: a first letter goes to the next row that starts with it, more letters refine the word.
  const jumpTo = (key) => {
    const now = Date.now();
    const typed = typedRef.current;
    const text = now - typed.at < TYPEAHEAD_MS ? typed.text + key : key;
    typedRef.current = { text, at: now };
    const start = text.length === 1 ? activeIndex + 1 : Math.max(activeIndex, 0);
    const word = text.toLowerCase();
    for (let step = 0; step < options.length; step += 1) {
      const index = (start + step) % options.length;
      if (isChoice(options[index]) && String(options[index].label).toLowerCase().startsWith(word)) {
        moveTo(index);
        return;
      }
    }
  };

  const onKeyDown = (event) => {
    if (disabled || event.altKey || event.ctrlKey || event.metaKey) return;
    const { key } = event;
    if (!open) {
      // Enter and Space open the list through the click they cause.
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        event.preventDefault();
        openList();
      }
      return;
    }
    const pending = typedRef.current.text && Date.now() - typedRef.current.at < TYPEAHEAD_MS;
    if (key === 'ArrowDown') {
      event.preventDefault();
      moveTo(stepFrom(options, activeIndex, 1));
    } else if (key === 'ArrowUp') {
      event.preventDefault();
      moveTo(stepFrom(options, activeIndex, -1));
    } else if (key === 'Home') {
      event.preventDefault();
      moveTo(stepFrom(options, -1, 1));
    } else if (key === 'End') {
      event.preventDefault();
      moveTo(stepFrom(options, options.length, -1));
    } else if (key === 'Enter' || (key === ' ' && !pending)) {
      event.preventDefault();
      // A browser may still click the button when the key goes up: the key-up below stops that for Space.
      spaceHandledRef.current = key === ' ';
      choose(activeIndex);
    } else if (key === 'Tab') {
      setOpen(false);
    } else if (key.length === 1) {
      event.preventDefault();
      jumpTo(key);
    }
  };

  const onKeyUp = (event) => {
    if (event.key === ' ' && spaceHandledRef.current) {
      spaceHandledRef.current = false;
      event.preventDefault();
    }
  };

  const captionId = `${id}-caption`;
  const valueId = `${id}-value`;
  const labelledBy = label || ariaLabel ? `${captionId} ${valueId}` : undefined;

  return (
    <div className={cn('relative min-w-0', className)}>
      <button
        ref={buttonRef}
        type="button"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${id}-list` : undefined}
        aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
        aria-labelledby={labelledBy}
        onClick={() => (open ? setOpen(false) : openList())}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        className={cn(
          'flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-xl border border-gray-200 bg-white px-3 py-2 text-left text-base text-neutral-800 shadow-sm transition-all focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-200 sm:text-sm',
          compact && 'sm:min-h-0 sm:text-xs',
          open && 'border-indigo-500 ring-2 ring-indigo-500/20',
          buttonClassName
        )}
      >
        {Icon && <Icon className="h-4 w-4 flex-shrink-0 text-indigo-500 dark:text-indigo-400" aria-hidden="true" />}
        <span className="min-w-0 flex-1">
          {label ? (
            <span id={captionId} className="block text-[11px] font-bold uppercase leading-tight tracking-wider text-neutral-500 dark:text-neutral-400">{label}</span>
          ) : ariaLabel ? (
            <span id={captionId} className="sr-only">{ariaLabel}</span>
          ) : null}
          <span id={valueId} className="block truncate font-semibold">{selected ? selected.label : placeholder}</span>
        </span>
        {selected?.hint && <span className="flex-shrink-0 text-xs font-normal tabular-nums text-neutral-500 dark:text-neutral-400">{selected.hint}</span>}
        <ChevronDown
          className={cn('h-3.5 w-3.5 flex-shrink-0 text-neutral-400 transition-transform duration-200', open && 'rotate-180 text-indigo-500')}
          aria-hidden="true"
        />
      </button>

      {open && (
        <FloatingList
          anchorRef={buttonRef}
          listRef={listRef}
          align={align}
          onDismiss={close}
          id={`${id}-list`}
          ariaLabel={ariaLabel ?? label}
        >
          {options.map((option, index) => (
            option.heading ? (
              <ListHeading key={`heading-${index}`}>{option.label}</ListHeading>
            ) : (
              <ListOption
                key={String(option.value)}
                id={optionId(index)}
                optionRef={index === activeIndex ? activeRef : undefined}
                active={index === activeIndex}
                selected={index === selectedIndex}
                compact={compact}
                hint={option.hint}
                onHover={() => setActiveIndex(index)}
                onChoose={() => choose(index)}
              >
                {option.label}
              </ListOption>
            )
          ))}
        </FloatingList>
      )}
    </div>
  );
}
