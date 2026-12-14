import { useCallback, useState } from 'react';
import { ArrowLeft, Undo2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useBackToClose } from '../../../hooks/useBackToClose';
import { useEscapeKey } from '../../../hooks/useEscapeKey';
import { characterName } from '../../../utils/characterNames';
import { cn } from '../../../utils/cn';
import { formatNumber } from '../../../utils/formatters';
import { CharacterThumb } from './CharacterThumb';
import { Busy, Failed } from './UnknownSection';
import { fetchRefused, fetchSettled, restoreMore, undoRefusal } from './characterRequests';
import { useMarkedList } from './useMarkedList';
import { errorText, headingClass, iconButton, mutedText, plainButton } from './windowStyles';
import { useFailureText } from './windowText';

const GRID = 'grid grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-x-3 gap-y-5 sm:grid-cols-[repeat(auto-fill,minmax(160px,1fr))]';

const namesOf = (characters, language) => (characters ?? []).map((character) => characterName(character, language) || character.id).join(', ');

// The thumbnail of a card, which opens the picture full size
function Thumb({ picture, index, onOpen }) {
  const { t } = useTranslation('characters');
  return (
    <div className="aspect-[3/4] overflow-hidden rounded-xl bg-gray-100 dark:bg-neutral-800">
      <button
        type="button"
        onClick={() => onOpen(index)}
        aria-label={t('pictures.open', { number: index + 1 })}
        className="block h-full w-full cursor-zoom-in"
      >
        <CharacterThumb preview={picture} />
      </button>
    </div>
  );
}

// A section of the page: a heading with the count of pictures, then the cards, 60 at a time.
function MarkedSection({ title, emptyText, list, children }) {
  const { t } = useTranslation('characters');
  let body;
  if (!list.loaded) {
    body = list.status === 'failed'
      ? <Failed onRetry={list.reload}>{t('pictures.failed')}</Failed>
      : <Busy>{t('pictures.loading')}</Busy>;
  } else {
    const shown = list.pictures.length;
    body = (
      <div aria-busy={list.status === 'loading'} className={cn(list.status === 'loading' && 'opacity-60 transition-opacity')}>
        {list.status === 'failed' && (
          <div role="alert" className="mb-4 flex flex-wrap items-center gap-3">
            <p className={errorText}>{list.message || t('pictures.failed')}</p>
            <button type="button" onClick={list.reload} className={plainButton}>{t('common:retry')}</button>
          </div>
        )}
        {shown > 0 ? (
          <>
            <div className={GRID}>{children}</div>
            {list.more === 'loading' && <Busy>{t('pictures.loading')}</Busy>}
            {shown < list.count && list.more !== 'loading' && (
              <div role={list.more === 'failed' ? 'alert' : undefined} className="mt-5 flex flex-wrap items-center justify-center gap-3">
                {list.more === 'failed' && <p className={errorText}>{t('pictures.failed')}</p>}
                <button type="button" onClick={list.loadMore} className={plainButton}>
                  {list.more === 'failed' ? t('common:retry') : t('pictures.more')}
                </button>
              </div>
            )}
          </>
        ) : (
          <p className={cn('py-8 text-center text-sm', mutedText)}>{emptyText}</p>
        )}
      </div>
    );
  }
  return (
    <section>
      <h4 className={headingClass}>
        {title}
        {list.loaded && <span className={cn('font-normal', mutedText)}>{formatNumber(list.count)}</span>}
      </h4>
      {body}
    </section>
  );
}

/**
 * The marked pictures, for the owner: the pictures marked as having no one else to name, and the pictures with "not
 * this character" marks, each with its Undo. Undoing "No one else" lists the picture on the "May show more characters"
 * page again (it loads when this page closes: `onBack()`); undoing a "not this" mark may bring the character back to the
 * picture, so `onChanged()` lets the window load its list again. `onOpenPicture(pictures, index, options)` shows a
 * picture full size. Esc and Back go back.
 */
export function MarkedPage({ onBack, onChanged, onOpenPicture, setToast }) {
  const { t, i18n } = useTranslation('characters');
  const language = i18n.language;
  const failureText = useFailureText();
  const settled = useMarkedList(fetchSettled);
  const refused = useMarkedList(fetchRefused);
  // The paths whose request runs: the buttons of those cards are off
  const [busyPaths, setBusyPaths] = useState(() => new Set());

  useEscapeKey(true, onBack);
  useBackToClose(true, onBack);

  const setBusy = useCallback((path, on) => setBusyPaths((previous) => {
    const next = new Set(previous);
    if (on) next.add(path);
    else next.delete(path);
    return next;
  }), []);

  const patchSettled = settled.patch;
  const patchRefused = refused.patch;
  // The names of a picture changed in the full-size view
  const changedInView = useCallback((path, characters) => {
    onChanged();
    if (Array.isArray(characters)) {
      patchSettled(path, { characters });
      patchRefused(path, { characters });
    }
  }, [onChanged, patchSettled, patchRefused]);
  const opener = (list) => (index) => (
    onOpenPicture?.(list.pictures, index, { canSetCover: false, onCharactersChanged: changedInView })
  );

  const undoSettled = async (picture) => {
    setBusy(picture.path, true);
    const result = await restoreMore([picture.path]);
    setBusy(picture.path, false);
    if (!result.ok) {
      setToast?.({ message: failureText(result), type: 'error' });
      return;
    }
    settled.remove(picture.path);
  };

  const undoNot = async (picture, character) => {
    setBusy(picture.path, true);
    const result = await undoRefusal(picture, character.id);
    setBusy(picture.path, false);
    if (!result.ok) {
      setToast?.({ message: failureText(result), type: 'error' });
      return;
    }
    const left = (picture.refused ?? []).filter((entry) => entry.id !== character.id);
    if (left.length === 0) {
      refused.remove(picture.path);
    } else {
      refused.patch(picture.path, {
        refused: left,
        ...(Array.isArray(result.data?.characters) ? { characters: result.data.characters } : {}),
      });
    }
    onChanged();
  };

  const openSettled = opener(settled);
  const openRefused = opener(refused);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-gray-100 px-3 py-2 pr-14 dark:border-neutral-800 sm:pl-4 sm:pr-16">
        <button type="button" onClick={onBack} aria-label={t('marked.back')} title={t('marked.back')} className={iconButton}>
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-bold text-neutral-900 dark:text-white">{t('marked.title')}</h3>
          <p className={cn('text-xs', mutedText)}>{t('marked.hint')}</p>
        </div>
      </div>
      <div className="custom-scrollbar flex min-h-0 flex-1 flex-col gap-8 overflow-y-auto p-4">
        <MarkedSection title={t('marked.settled')} emptyText={t('marked.settledEmpty')} list={settled}>
          {settled.pictures.map((picture, index) => (
            <div key={picture.path} className="flex h-full min-w-0 flex-col gap-2" data-testid="settled-card">
              <Thumb picture={picture} index={index} onOpen={openSettled} />
              <p className="break-words text-sm font-semibold text-neutral-900 dark:text-white">{namesOf(picture.characters, language)}</p>
              <button
                type="button"
                onClick={() => undoSettled(picture)}
                disabled={busyPaths.has(picture.path)}
                className={cn(plainButton, 'mt-auto w-full px-2 text-xs')}
              >
                <Undo2 className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
                {t('unknown.undo')}
              </button>
            </div>
          ))}
        </MarkedSection>
        <MarkedSection title={t('marked.refused')} emptyText={t('marked.refusedEmpty')} list={refused}>
          {refused.pictures.map((picture, index) => (
            <div key={picture.path} className="flex h-full min-w-0 flex-col gap-2" data-testid="refused-card">
              <Thumb picture={picture} index={index} onOpen={openRefused} />
              <p className="break-words text-sm font-semibold text-neutral-900 dark:text-white">{namesOf(picture.characters, language)}</p>
              <ul className="mt-auto flex flex-col gap-1.5">
                {(picture.refused ?? []).map((character) => {
                  const name = characterName(character, language) || character.id;
                  return (
                    <li
                      key={character.id}
                      className="flex min-w-0 items-center justify-between gap-1 rounded-lg border border-gray-200 bg-gray-50 py-0.5 pl-2.5 pr-0.5 text-xs dark:border-neutral-700 dark:bg-neutral-800/60"
                    >
                      <span className="min-w-0 break-words font-semibold text-neutral-700 dark:text-neutral-300">{name}</span>
                      <button
                        type="button"
                        onClick={() => undoNot(picture, character)}
                        disabled={busyPaths.has(picture.path)}
                        aria-label={t('marked.undoNot', { name })}
                        title={t('marked.undoNot', { name })}
                        className="flex-shrink-0 rounded-md px-2 py-2 text-xs font-bold text-indigo-600 underline underline-offset-2 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-40 dark:text-indigo-400 dark:hover:bg-neutral-700"
                      >
                        {t('unknown.undo')}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </MarkedSection>
      </div>
    </div>
  );
}
