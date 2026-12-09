import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ChevronDown, Plus } from 'lucide-react';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { cn } from '../../utils/cn';
import { FloatingList, ListOption } from './FloatingList';

const MAX_ROWS = 200;
// The list helps, it must not cover the form: about eight rows
const LIST_HEIGHT = 280;

// The same word whatever its case, width or spacing
const fold = (text) => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[\s_·・-]+/g, '');

// Enter belongs to the input method while it composes (Chinese, Japanese); some browsers only say so with keyCode 229.
const isComposing = (event) => event.nativeEvent?.isComposing === true || event.keyCode === 229;

const NO_SUGGESTIONS = Object.freeze([]);

/**
 * A text field with a list of suggestions that is free text first: whatever is typed stays, the list only helps. A click
 * opens the whole list; typing narrows it down.
 * `suggestions`: [{ value, label?, hint?, match? }]: `value` is what the field gets when the row is chosen, `label` what
 * the row shows (the value by default), `hint` a second name, `match` more texts to find the row by (the same name in
 * the other language). Typed text is found anywhere in the label, the value or a match. `newLabel(text)` makes the
 * last row, "New series X", which is shown while the text is not exactly one of the suggestions.
 */
export function SuggestInput({
  value,
  onChange,
  suggestions = NO_SUGGESTIONS,
  newLabel,
  placeholder,
  ariaLabel,
  id,
  maxLength,
  disabled = false,
  autoFocus = false,
  className,
  inputRef: outerRef,
}) {
  const [open, setOpen] = useState(false);
  // Whether the text narrows the list down: not while it was only opened, when it is the answer already there
  const [narrowed, setNarrowed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const innerRef = useRef(null);
  const inputRef = outerRef ?? innerRef;
  const listRef = useRef(null);
  const activeRef = useRef(null);
  const byKeyboardRef = useRef(false);
  const listId = useId();
  const optionId = (index) => `${listId}-option-${index}`;

  const text = value.trim();
  const needle = narrowed ? fold(text) : '';

  // Suggestions with their texts folded once, not at every key.
  const folded = useMemo(() => suggestions.map((suggestion) => ({
    suggestion,
    texts: [suggestion.label, suggestion.value, ...(suggestion.match ?? [])].map(fold).filter(Boolean),
  })), [suggestions]);

  const rows = useMemo(() => {
    const found = folded
      .filter(({ texts }) => !needle || texts.some((entry) => entry.includes(needle)))
      // Those that start with the text come first, the rest keep their order.
      .sort((a, b) => Number(b.texts.some((entry) => entry.startsWith(needle))) - Number(a.texts.some((entry) => entry.startsWith(needle))))
      .slice(0, MAX_ROWS)
      .map(({ suggestion }) => ({ kind: 'suggestion', key: `s:${suggestion.value}`, suggestion }));
    const exact = folded.some(({ texts }) => texts.includes(needle));
    if (newLabel && needle && !exact) found.push({ kind: 'new', key: 'new', text });
    return found;
  }, [folded, needle, text, newLabel]);

  const visible = open && rows.length > 0;
  const active = visible && activeIndex >= 0 && activeIndex < rows.length ? activeIndex : -1;

  const close = useCallback(() => setOpen(false), []);
  useEscapeKey(visible, close);

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus, inputRef]);

  useEffect(() => {
    if (active < 0 || !byKeyboardRef.current) return;
    byKeyboardRef.current = false;
    activeRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  const openAll = () => {
    setNarrowed(false);
    setActiveIndex(-1);
    setOpen(true);
  };

  const choose = (row) => {
    onChange(row.kind === 'new' ? row.text : row.suggestion.value);
    setOpen(false);
    setActiveIndex(-1);
  };

  const onKeyDown = (event) => {
    if (isComposing(event) || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!visible) {
        if (suggestions.length === 0) return;
        event.preventDefault();
        openAll();
        return;
      }
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      byKeyboardRef.current = true;
      setActiveIndex(active < 0 ? (step === 1 ? 0 : rows.length - 1) : (active + step + rows.length) % rows.length);
    } else if (event.key === 'Enter' && active >= 0) {
      // Not a submit of the form around: the row is the answer
      event.preventDefault();
      choose(rows[active]);
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };

  return (
    <div className={cn('relative min-w-0', className)}>
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        aria-expanded={visible}
        aria-controls={visible ? listId : undefined}
        aria-activedescendant={active >= 0 ? optionId(active) : undefined}
        aria-autocomplete="list"
        aria-label={ariaLabel}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        value={value}
        maxLength={maxLength}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(event) => {
          onChange(event.target.value);
          setNarrowed(true);
          setOpen(true);
          setActiveIndex(-1);
        }}
        onClick={() => {
          if (!open) openAll();
        }}
        onKeyDown={onKeyDown}
        onBlur={close}
        className="min-h-10 w-full rounded-xl border border-gray-200 bg-white py-2 pl-3 pr-9 text-base text-neutral-900 outline-none transition-all placeholder:text-neutral-400 focus:border-indigo-400 focus:ring-4 focus:ring-indigo-500/10 disabled:opacity-60 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-100 sm:text-sm"
      />
      <ChevronDown
        className={cn('pointer-events-none absolute right-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-neutral-400 transition-transform duration-200', visible && 'rotate-180 text-indigo-500')}
        aria-hidden="true"
      />
      {visible && (
        <FloatingList anchorRef={inputRef} listRef={listRef} maxHeight={LIST_HEIGHT} sameWidth onDismiss={close} id={listId} ariaLabel={ariaLabel ?? placeholder}>
          {rows.map((row, index) => (
            <ListOption
              key={row.key}
              id={optionId(index)}
              optionRef={index === active ? activeRef : undefined}
              active={index === active}
              selected={false}
              hint={row.kind === 'suggestion' ? row.suggestion.hint : undefined}
              onHover={() => setActiveIndex(index)}
              onChoose={() => choose(row)}
            >
              {row.kind === 'new' ? (
                <span className="inline-flex items-center gap-1.5">
                  <Plus className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
                  {newLabel(row.text)}
                </span>
              ) : (
                row.suggestion.label ?? row.suggestion.value
              )}
            </ListOption>
          ))}
        </FloatingList>
      )}
    </div>
  );
}
