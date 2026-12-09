import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, EyeOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useBackToClose } from '../../../hooks/useBackToClose';
import { useEscapeKey } from '../../../hooks/useEscapeKey';
import { useRenderSteps } from '../../../hooks/useRenderSteps';
import { NEEDED_PICTURES } from '../../../utils/characterList';
import { cn } from '../../../utils/cn';
import { formatNumber } from '../../../utils/formatters';
import { CharacterThumb, Tick } from './CharacterThumb';
import { WhoIsThis } from './WhoIsThis';
import { Busy, Failed } from './UnknownSection';
import { MAX_PATHS, hidePictures, loadGroup, markPictures, unhidePictures } from './characterRequests';
import { iconButton, mutedText, plainButton } from './windowStyles';
import { useFailureText } from './windowText';

const PictureTick = memo(function PictureTick({ picture, number, on, onToggle }) {
  const { t } = useTranslation('characters');
  return (
    <button
      type="button"
      aria-pressed={on}
      aria-label={t('unknown.picture', { number })}
      onClick={() => onToggle(picture.path)}
      className="relative aspect-[3/4] overflow-hidden rounded-xl bg-gray-100 dark:bg-neutral-800"
    >
      <span className={cn('block h-full w-full transition-opacity', !on && 'opacity-40')}>
        <CharacterThumb preview={picture} />
      </span>
      <Tick on={on} className="absolute left-2 top-2" />
    </button>
  );
});

/**
 * One group of Unrecognized: all its pictures as ticks (the surest are ticked already), Hide group, and "Who is
 * this?" at the bottom. Loads the group itself. `onGone()`: the group is not there any more (the pictures changed
 * meanwhile). `onDone()` after the pictures were named or the group was hidden: the window goes back and loads again.
 * Hiding says so in a toast with Undo, which shows the pictures again and calls `onRestored()`.
 */
export function UnknownGroupPage({ group, seriesSuggestions, onBack, onGone, onDone, onRestored, setToast }) {
  const { t } = useTranslation('characters');
  const failureText = useFailureText();
  const [load, setLoad] = useState({ status: 'loading', pictures: [], message: '' });
  const [ticked, setTicked] = useState(() => new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEscapeKey(true, onBack);
  useBackToClose(true, onBack);
  const goneRef = useRef(onGone);
  useEffect(() => {
    goneRef.current = onGone;
  });

  // The window may leave this page while the group loads: the answer is then dropped.
  useEffect(() => {
    let current = true;
    setLoad({ status: 'loading', pictures: [], message: '' });
    loadGroup(group.id).then((result) => {
      if (!current) return;
      if (result.ok) {
        const pictures = Array.isArray(result.data?.pictures) ? result.data.pictures : [];
        setLoad({ status: 'ready', pictures, message: '' });
        setTicked(new Set(pictures.filter((picture) => picture.sure).map((picture) => picture.path)));
      } else if (result.status === 404) {
        goneRef.current();
      } else {
        setLoad({ status: 'failed', pictures: [], message: result.message });
      }
    });
    return () => { current = false; };
  }, [group.id, attempt]);

  const { pictures } = load;
  const toggle = useCallback((path) => setTicked((previous) => {
    const next = new Set(previous);
    if (next.has(path)) next.delete(path);
    else next.add(path);
    return next;
  }), []);
  const tickedPaths = useMemo(() => pictures.filter((picture) => ticked.has(picture.path)).map((picture) => picture.path), [pictures, ticked]);

  const { limit, hasMore, sentinelRef } = useRenderSteps(pictures.length, group.id);

  const name = async (target, label) => {
    const paths = tickedPaths.slice(0, MAX_PATHS);
    setBusy(true);
    setError('');
    const result = await markPictures(paths, target);
    setBusy(false);
    if (!result.ok) {
      if (result.status === 404) onGone();
      else setError(failureText(result));
      return;
    }
    const marked = Number.isFinite(result.data?.marked) ? result.data.marked : paths.length;
    if (target.character_id) {
      setToast({ message: t('unknown.addedTo', { count: marked, formatted: formatNumber(marked), name: label }), type: 'success' });
    } else {
      // The answer says how many pictures the new character was taught with and how many it needs.
      const needed = Number(result.data?.own?.needed) > 0 ? Number(result.data.own.needed) : NEEDED_PICTURES;
      const examples = Number.isFinite(result.data?.own?.examples) ? result.data.own.examples : marked;
      setToast(examples >= needed
        ? { message: t('unknown.created', { name: label }), type: 'success' }
        : { message: t('unknown.createdNeedMore', { count: needed - examples, name: label }), type: 'info' });
    }
    onDone();
  };

  const hide = async () => {
    const paths = pictures.map((picture) => picture.path);
    setBusy(true);
    setError('');
    const result = await hidePictures(paths);
    setBusy(false);
    if (!result.ok) {
      setError(failureText(result));
      return;
    }
    // Undo runs after this page has gone: it only needs the paths and the callbacks of the window.
    const undo = async () => {
      const shown = await unhidePictures(paths);
      if (shown.ok) onRestored?.();
      setToast(shown.ok
        ? { message: t('unknown.restoredToast'), type: 'success' }
        : { message: failureText(shown), type: 'error' });
    };
    setToast({ message: t('unknown.hiddenToast'), type: 'success', action: { label: t('unknown.undo'), onClick: undo } });
    onDone();
  };

  const total = load.status === 'ready' ? pictures.length : group.count;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-gray-100 px-3 py-2 pr-14 dark:border-neutral-800 sm:pl-4 sm:pr-16">
        <button type="button" onClick={onBack} aria-label={t('unknown.backToGroups')} title={t('unknown.backToGroups')} className={iconButton}>
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-bold text-neutral-900 dark:text-white">{t('unknown.groupTitle', { count: total, formatted: formatNumber(total) })}</h3>
          <p className={cn('text-xs', mutedText)}>{t('unknown.groupHint')}</p>
        </div>
        <button type="button" onClick={hide} disabled={busy || load.status !== 'ready'} className={plainButton}>
          <EyeOff className="h-4 w-4" aria-hidden="true" />
          {t('unknown.hide')}
        </button>
      </div>

      <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
        {load.status === 'loading' && <Busy>{t('unknown.loadingGroup')}</Busy>}
        {load.status === 'failed' && <Failed onRetry={() => setAttempt((count) => count + 1)}>{load.message || t('unknown.failedGroup')}</Failed>}
        {load.status === 'ready' && (
          <>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-2 sm:grid-cols-[repeat(auto-fill,minmax(120px,1fr))]">
              {pictures.slice(0, limit).map((picture, index) => (
                <PictureTick key={picture.path} picture={picture} number={index + 1} on={ticked.has(picture.path)} onToggle={toggle} />
              ))}
            </div>
            {hasMore && <div ref={sentinelRef} aria-hidden="true" className="h-px" />}
          </>
        )}
      </div>

      {load.status === 'ready' && (
        <WhoIsThis
          ticked={tickedPaths.length}
          busy={busy}
          error={error}
          seriesSuggestions={seriesSuggestions}
          onName={name}
        />
      )}
    </div>
  );
}
