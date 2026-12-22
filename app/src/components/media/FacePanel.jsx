import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, EyeOff, UserRound, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useBackToClose } from '../../hooks/useBackToClose';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { cn } from '../../utils/cn';
import { SuggestInput } from '../common/SuggestInput';
import { FaceTile } from '../people/FaceTile';
import { MAX_NAME_LENGTH, foldName } from '../people/peopleList';
import { fetchPeople } from '../people/peopleRequests';
import { usePhrases } from '../people/peopleText';

const WIDE = '(min-width: 640px)';
const WIDTH = 288;
const GAP = 8;

// Enter belongs to the input method while it composes (Chinese, Japanese); some browsers only say so with keyCode 229.
const isComposing = (event) => event.nativeEvent?.isComposing === true || event.keyCode === 229;

const BUTTON = 'flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-xl border border-gray-200 px-3 py-2 text-left text-sm font-semibold hover:bg-gray-100 dark:border-neutral-700 dark:hover:bg-neutral-800';

// Beside the frame where there is room, else where it fits best. Null on a phone: the panel is a sheet there.
const popoverPlace = (anchor, panel) => {
  if (!anchor || !window.matchMedia?.(WIDE)?.matches) return null;
  const rect = anchor.getBoundingClientRect();
  const { innerWidth, innerHeight } = window;
  let left = rect.right + GAP;
  if (left + WIDTH > innerWidth - GAP) left = rect.left - GAP - WIDTH;
  left = Math.min(Math.max(left, GAP), Math.max(GAP, innerWidth - WIDTH - GAP));
  const top = Math.min(Math.max(rect.top, GAP), Math.max(GAP, innerHeight - panel.offsetHeight - GAP));
  return { left, top, right: 'auto', bottom: 'auto', width: WIDTH };
};

// The name of a face without one: the field with the known people as suggestions.
const NameForm = ({ face, onAssign }) => {
  const { t } = useTranslation('media');
  const { photos } = usePhrases();
  const [name, setName] = useState('');
  const [people, setPeople] = useState([]);
  useEffect(() => {
    let live = true;
    fetchPeople().then((result) => {
      if (live && result.ok) setPeople(result.data?.people ?? []);
    });
    return () => { live = false; };
  }, []);

  const submit = () => {
    const typed = name.trim();
    if (!typed) return;
    // A person there is goes by id, and shows with the name as it is written; anything else is sent as typed
    const known = people.find((person) => foldName(person.name) === foldName(typed));
    if (known) onAssign(face, { person_id: known.id }, known.name);
    else onAssign(face, { name: typed }, typed);
  };

  return (
    <form
      className="flex items-start gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      onKeyDown={(event) => {
        // The list takes Enter for its own row (defaultPrevented); a composing Enter only ends the composition
        if (event.key !== 'Enter' || event.defaultPrevented || event.target.tagName !== 'INPUT') return;
        event.preventDefault();
        if (!isComposing(event)) submit();
      }}
    >
      <SuggestInput
        className="flex-1"
        value={name}
        onChange={setName}
        maxLength={MAX_NAME_LENGTH}
        ariaLabel={t('faces.nameLabel')}
        placeholder={t('faces.namePlaceholder')}
        suggestions={people.map((person) => ({ value: person.name, hint: photos(person.photos) }))}
        newLabel={(text) => t('faces.newPerson', { name: text })}
      />
      <button
        type="submit"
        disabled={!name.trim()}
        className="min-h-10 flex-shrink-0 cursor-pointer rounded-xl bg-indigo-600 px-3 text-sm font-semibold text-white hover:bg-indigo-500 disabled:cursor-default disabled:opacity-50"
      >
        {t('faces.save')}
      </button>
    </form>
  );
};

/**
 * What can be done with one face of the photo, for the owner: a popover beside its frame (`anchor`) on wide screens,
 * a sheet at the bottom on a phone. `actions` are those of useLightboxPeople. Esc, Back and a click beside it close
 * it, and the focus goes back to the frame. It is put into `anchor`'s theme root, outside the scrolling view.
 */
export const FacePanel = ({ face, title, anchor, onClose, actions, onOpenPerson }) => {
  const { t } = useTranslation('media');
  const panelRef = useRef(null);
  const [place, setPlace] = useState(null);
  useEscapeKey(true, onClose);
  useBackToClose(true, onClose);

  useLayoutEffect(() => {
    const update = () => setPlace(popoverPlace(anchor, panelRef.current));
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [anchor, face]);

  useEffect(() => {
    const panel = panelRef.current;
    panel?.focus({ preventScroll: true });
    return () => {
      // Only when the panel is gone: StrictMode runs this once while it stays
      if (!panel?.isConnected && anchor?.isConnected) anchor.focus({ preventScroll: true });
    };
  }, [anchor]);

  const { person, hidden } = face;
  const guesses = person || hidden ? [] : face.maybe ?? [];
  let heading;
  if (hidden) heading = t('faces.hiddenText');
  else if (!person) heading = t('faces.who');
  else heading = t(face.source === 'auto' ? 'faces.foundByVblis' : 'faces.confirmedByYou', { name: person.name });

  // Events of a portal reach the view's handlers through React: a touch here is no swipe, a click no click outside
  const stop = (event) => event.stopPropagation();

  return createPortal(
    <div onClick={stop} onMouseDown={stop} onPointerDown={stop} onPointerUp={stop}>
      <div
        aria-hidden="true"
        data-testid="face-panel-backdrop"
        onClick={onClose}
        // Not bg-black: the Terminal theme makes that opaque, and the photo has to stay in sight
        className="fixed inset-0 z-[84] bg-[rgb(0_0_0/0.4)] sm:bg-transparent"
      />
      <div
        ref={panelRef}
        role="dialog"
        aria-label={title}
        tabIndex={-1}
        style={place ?? undefined}
        className="custom-scrollbar fixed inset-x-0 bottom-0 z-[85] flex max-h-[80dvh] flex-col gap-2 overflow-y-auto overscroll-contain rounded-t-2xl border border-gray-200 bg-white p-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] text-neutral-900 shadow-2xl outline-none dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100 sm:mx-auto sm:max-w-sm sm:rounded-2xl sm:pb-3"
      >
        <div className="flex items-center gap-3">
          <FaceTile faceId={face.id} size="row" name="" />
          <p className="min-w-0 flex-1 break-words text-sm font-bold">{heading}</p>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common:close')}
            className="flex h-10 w-10 flex-shrink-0 cursor-pointer items-center justify-center rounded-lg text-neutral-500 hover:bg-gray-100 dark:hover:bg-neutral-800"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        {hidden && (
          <button type="button" onClick={() => actions.unhide(face)} className={BUTTON}>
            {t('faces.showAgain')}
          </button>
        )}

        {!hidden && person && (
          <>
            {face.source === 'auto' && (
              <button type="button" disabled={!person.id} onClick={() => actions.confirm(face)} className={BUTTON}>
                <Check className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">{t('people:face.yes', { name: person.name })}</span>
              </button>
            )}
            <button type="button" disabled={!person.id} onClick={() => actions.refuse(face)} className={BUTTON}>
              <X className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">{t('people:face.not', { name: person.name })}</span>
            </button>
            <button type="button" disabled={!person.id} onClick={() => onOpenPerson?.(person.id)} className={BUTTON}>
              <UserRound className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">{t('faces.openPerson', { name: person.name })}</span>
            </button>
          </>
        )}

        {!hidden && !person && (
          <>
            {guesses.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {guesses.map((guess) => (
                  <button
                    key={guess.id}
                    type="button"
                    onClick={() => actions.assign(face, { person_id: guess.id }, guess.name)}
                    className={cn(BUTTON, 'w-auto rounded-full border-dashed')}
                  >
                    {t('faces.guess', { name: guess.name })}
                  </button>
                ))}
              </div>
            )}
            <NameForm face={face} onAssign={actions.assign} />
          </>
        )}

        {!hidden && (
          <button type="button" onClick={() => actions.hide(face)} className={BUTTON}>
            <EyeOff className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
            {t('people:face.hide')}
          </button>
        )}
      </div>
    </div>,
    anchor?.closest?.('.terminal-theme') ?? document.body
  );
};
