import { memo, useCallback, useState } from 'react';
import { Plus, UserRoundCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { characterName } from '../../../utils/characterNames';
import { cn } from '../../../utils/cn';
import { formatNumber } from '../../../utils/formatters';
import { CharacterThumb } from './CharacterThumb';
import { Busy, Failed } from './UnknownSection';
import { addCharacterToPicture, dismissMore, restoreMore } from './characterRequests';
import { errorText, mutedText, plainButton } from './windowStyles';
import { useFailureText } from './windowText';

const names = (characters, language) => (characters ?? []).map((character) => characterName(character, language) || character.id).join(', ');

const MoreCard = memo(function MoreCard({ picture, index, busy, language, onOpen, onAdd, onDismiss }) {
  const { t } = useTranslation('characters');
  const maybe = Array.isArray(picture.maybe) ? picture.maybe : [];
  return (
    // The card fills the height of its row, the suggestions take what is free and the button sits at the bottom, so the
    // buttons of a row are level whatever the number of names and suggestions.
    <div className="flex h-full min-w-0 flex-col gap-2" data-testid="more-card">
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
      <p className="break-words text-sm font-semibold text-neutral-900 dark:text-white">{names(picture.characters, language)}</p>
      {maybe.length > 0 ? (
        <div className="flex flex-1 flex-col gap-1.5" data-testid="more-suggestions">
          <p className={cn('text-xs', mutedText)}>{t('more.maybeAlso')}</p>
          <div className="flex flex-wrap gap-1.5">
            {maybe.map((character) => (
              <button
                key={character.id}
                type="button"
                onClick={() => onAdd(picture, character)}
                disabled={busy}
                className="inline-flex min-h-10 max-w-full items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1 text-left text-xs font-semibold text-indigo-700 transition-colors hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-indigo-500/30 dark:bg-indigo-500/10 dark:text-indigo-300 dark:hover:bg-indigo-500/20"
              >
                <Plus className="h-3.5 w-3.5 flex-shrink-0" aria-hidden="true" />
                <span className="min-w-0 break-words">{characterName(character, language) || character.id}</span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <p className={cn('flex-1 text-xs', mutedText)} data-testid="more-suggestions">{t('more.noSuggestions')}</p>
      )}
      <button
        type="button"
        onClick={() => onDismiss(picture)}
        disabled={busy}
        aria-label={t('more.noOneElseHint')}
        title={t('more.noOneElseHint')}
        className={cn(plainButton, 'mt-auto w-full px-2 text-xs')}
      >
        <UserRoundCheck className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
        {t('more.noOneElse')}
      </button>
    </div>
  );
});

/**
 * "May show more characters": the named pictures that seem to show more people than they have names, each with the
 * characters it may also show. `more` is the result of useMorePictures. Adding a suggestion changes the card in place
 * (the card stays, with the suggestions left) and calls `onChanged()` (the window loads its list again, not this page);
 * "No one else" takes the card away with an Undo in a toast. `onOpenPicture(pictures, index, options)` shows a picture
 * full size, `onShowMarked()` opens the page of the marked pictures.
 */
export function MoreSection({ more, onOpenPicture, onChanged, onShowMarked, setToast }) {
  const { t, i18n } = useTranslation('characters');
  const language = i18n.language;
  const failureText = useFailureText();
  const { pictures, patch, remove, reload } = more;
  // The paths whose request is running: their buttons are off
  const [busyPaths, setBusyPaths] = useState(() => new Set());
  const [showing, setShowing] = useState(false);

  const setBusy = useCallback((path, on) => setBusyPaths((previous) => {
    const next = new Set(previous);
    if (on) next.add(path);
    else next.delete(path);
    return next;
  }), []);

  const open = useCallback((index) => onOpenPicture?.(pictures, index, { canSetCover: false }), [onOpenPicture, pictures]);

  const add = useCallback(async (picture, character) => {
    setBusy(picture.path, true);
    const result = await addCharacterToPicture(picture, character.id);
    setBusy(picture.path, false);
    if (!result.ok) {
      setToast?.({ message: failureText(result), type: 'error' });
      return;
    }
    // The card stays and shows the new names and the suggestions left; nothing is loaded again but the window's list
    // (the counts of the characters). Without a reply for them, the old suggestions less the added character stay.
    patch(picture.path, (current) => ({
      characters: Array.isArray(result.data?.characters) ? result.data.characters : [...(current.characters ?? []), character],
      maybe: Array.isArray(result.data?.maybe)
        ? result.data.maybe
        : (Array.isArray(current.maybe) ? current.maybe : []).filter((entry) => entry.id !== character.id),
    }));
    setToast?.({ message: t('more.added', { name: characterName(character, language) || character.id }), type: 'success' });
    onChanged?.();
  }, [setBusy, patch, onChanged, setToast, failureText, t, language]);

  const dismiss = useCallback(async (picture) => {
    setBusy(picture.path, true);
    const result = await dismissMore([picture.path]);
    setBusy(picture.path, false);
    if (!result.ok) {
      setToast?.({ message: failureText(result), type: 'error' });
      return;
    }
    remove(picture.path, result.data);
    // Undo runs from the toast, maybe after this page has gone: it only needs the path and the loader of the window.
    const undo = async () => {
      const restored = await restoreMore([picture.path]);
      if (restored.ok) reload();
      else setToast?.({ message: failureText(restored), type: 'error' });
    };
    setToast?.({ message: t('more.dismissedOne'), type: 'success', action: { label: t('unknown.undo'), onClick: undo } });
  }, [setBusy, remove, reload, setToast, failureText, t]);

  const showAgain = async () => {
    setShowing(true);
    const result = await restoreMore();
    setShowing(false);
    if (!result.ok) {
      setToast?.({ message: failureText(result), type: 'error' });
      return;
    }
    reload();
  };

  if (!more.loaded) {
    return more.status === 'failed'
      ? <Failed onRetry={reload}>{t('pictures.failed')}</Failed>
      : <Busy>{t('pictures.loading')}</Busy>;
  }
  const shown = pictures.length;
  return (
    <div aria-busy={more.status === 'loading'} className={cn(more.status === 'loading' && 'opacity-60 transition-opacity')}>
      {more.status === 'failed' && (
        <div role="alert" className="mb-4 flex flex-wrap items-center gap-3">
          <p className={errorText}>{more.message || t('pictures.failed')}</p>
          <button type="button" onClick={reload} className={plainButton}>{t('common:retry')}</button>
        </div>
      )}
      {/* The marks first, where they are found without scrolling: how many pictures have no one else, the page of
          the marked pictures, and Show them again */}
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2" data-testid="more-marks">
        {more.dismissed > 0 && (
          <p className={cn('text-sm', mutedText)}>
            {t('more.dismissed', { count: more.dismissed, formatted: formatNumber(more.dismissed) })}
          </p>
        )}
        <button type="button" onClick={onShowMarked} className={plainButton}>{t('more.seeMarked')}</button>
        {more.dismissed > 0 && (
          <button type="button" onClick={showAgain} disabled={showing} className={plainButton}>{t('more.showAgain')}</button>
        )}
      </div>
      {shown > 0 ? (
        <>
          <p className={cn('mb-4 max-w-2xl text-sm', mutedText)}>{t('more.intro')}</p>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-x-3 gap-y-5 sm:grid-cols-[repeat(auto-fill,minmax(160px,1fr))]">
            {pictures.map((picture, index) => (
              <MoreCard
                key={picture.path}
                picture={picture}
                index={index}
                busy={busyPaths.has(picture.path)}
                language={language}
                onOpen={open}
                onAdd={add}
                onDismiss={dismiss}
              />
            ))}
          </div>
          {more.more === 'loading' && <Busy>{t('pictures.loading')}</Busy>}
          {shown < more.count && more.more !== 'loading' && (
            <div role={more.more === 'failed' ? 'alert' : undefined} className="mt-5 flex flex-wrap items-center justify-center gap-3">
              {more.more === 'failed' && <p className={errorText}>{t('pictures.failed')}</p>}
              <button type="button" onClick={more.loadMore} className={plainButton}>
                {more.more === 'failed' ? t('common:retry') : t('pictures.more')}
              </button>
            </div>
          )}
        </>
      ) : (
        <p className={cn('py-12 text-center text-sm', mutedText)}>{t('more.empty')}</p>
      )}
    </div>
  );
}
