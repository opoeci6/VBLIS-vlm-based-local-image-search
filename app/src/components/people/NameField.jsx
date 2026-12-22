import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { cn } from '../../utils/cn';
import { FloatingList, ListOption } from '../common/FloatingList';
import { errorText, inputClass } from '../characters/window/windowStyles';
import { FaceTile } from './FaceTile';
import { MAX_NAME_LENGTH } from './peopleList';
import { suggestPeople } from './peopleRequests';
import { usePhrases } from './peopleText';

const SUGGESTIONS = 8;
const PAUSE_MS = 150;
const LIST_HEIGHT = 280;
const NONE = Object.freeze([]);

// Enter belongs to the input method while it composes (Chinese, Japanese); some browsers only say so with keyCode 229.
const isComposing = (event) => event.nativeEvent?.isComposing === true || event.keyCode === 229;

// The people already named whose name matches `query`, while `wanted`, after a short pause. Only the newest answer
// counts; the last one stays while the next is on its way.
function useSuggestions(query, wanted) {
  const [state, setState] = useState({ failed: false, people: NONE });
  useEffect(() => {
    if (!wanted) return undefined;
    let current = true;
    const timer = setTimeout(async () => {
      const result = await suggestPeople(query.trim(), SUGGESTIONS);
      if (!current) return;
      const people = Array.isArray(result.data?.people) ? result.data.people : null;
      setState(result.ok && people ? { failed: false, people } : { failed: true, people: NONE });
    }, PAUSE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, wanted]);
  return state;
}

/**
 * The name field of a group: free text, with the people already named as suggestions, by cover face and number of
 * photos. A click, typing or an arrow key opens the list, the arrows move in it, Enter takes the row and Esc closes
 * only the list; Enter without a marked row submits the form around. A taken or prefilled name lists everybody until
 * something is typed.
 *  - `value`, `onChange(text)`: what is typed
 *  - `onChoose(person)`: a suggestion was taken (its row of GET /people/suggest)
 */
export function NameField({ value, onChange, onChoose, inputRef, className }) {
  const { t } = useTranslation('people');
  const phrases = usePhrases();
  const [open, setOpen] = useState(false);
  const [narrowed, setNarrowed] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const listRef = useRef(null);
  const activeRef = useRef(null);
  const listId = useId();
  const optionId = (index) => `${listId}-option-${index}`;

  const { people, failed } = useSuggestions(narrowed ? value : '', open);
  const visible = open && people.length > 0;
  const active = visible && activeIndex < people.length ? activeIndex : -1;

  const close = useCallback(() => {
    setOpen(false);
    setActiveIndex(-1);
  }, []);
  useEscapeKey(visible, close);

  useEffect(() => {
    if (active >= 0) activeRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  const choose = (person) => {
    close();
    setNarrowed(false);
    onChoose(person);
  };

  const onKeyDown = (event) => {
    if (isComposing(event)) {
      if (event.key === 'Enter') event.preventDefault();
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!visible) {
        setOpen(true);
        return;
      }
      const step = event.key === 'ArrowDown' ? 1 : -1;
      if (active < 0) setActiveIndex(step === 1 ? 0 : people.length - 1);
      else setActiveIndex((active + step + people.length) % people.length);
    } else if (event.key === 'Enter') {
      // With a row marked, the row is the answer, not yet the form
      if (active >= 0) {
        event.preventDefault();
        choose(people[active]);
      } else {
        close();
      }
    } else if (event.key === 'Tab') {
      close();
    }
  };

  return (
    <div className={cn('relative min-w-0', className)}>
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-expanded={visible}
        aria-controls={visible ? listId : undefined}
        aria-activedescendant={active >= 0 ? optionId(active) : undefined}
        aria-autocomplete="list"
        aria-label={t('group.name')}
        placeholder={t('group.name')}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        maxLength={MAX_NAME_LENGTH}
        value={value}
        onChange={(event) => {
          onChange(event.target.value);
          setNarrowed(true);
          setOpen(true);
          setActiveIndex(-1);
        }}
        onClick={() => setOpen(true)}
        onKeyDown={onKeyDown}
        onBlur={close}
        className={inputClass}
      />
      {open && failed && <p role="alert" className={errorText}>{t('list.failed')}</p>}
      {visible && (
        <FloatingList anchorRef={inputRef} listRef={listRef} maxHeight={LIST_HEIGHT} sameWidth onDismiss={close} id={listId} ariaLabel={t('group.suggestions')}>
          {people.map((person, index) => (
            <ListOption
              key={person.id}
              id={optionId(index)}
              optionRef={index === active ? activeRef : undefined}
              active={index === active}
              selected={false}
              hint={phrases.photos(person.photos)}
              onHover={() => setActiveIndex(index)}
              onChoose={() => choose(person)}
            >
              <span className="flex items-center gap-2.5">
                <FaceTile size="row" faceId={person.cover} />
                <span className="min-w-0 truncate">{person.name}</span>
              </span>
            </ListOption>
          ))}
        </FloatingList>
      )}
    </div>
  );
}
