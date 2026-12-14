import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Check, Image as ImageIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useBackToClose } from '../../../hooks/useBackToClose';
import { useEscapeKey } from '../../../hooks/useEscapeKey';
import { cn } from '../../../utils/cn';
import { CharacterThumb } from './CharacterThumb';
import { Busy, Failed } from './UnknownSection';
import { fetchCharacterPictures } from './characterRequests';
import { isSamePicture } from '../../../utils/samePicture';
import { useCover } from './useCover';
import { errorText, iconButton, mutedText, plainButton } from './windowStyles';
import { usePhrases } from './windowText';

// Pictures asked for at a time; the next page is asked for when the end of the grid comes near.
export const PAGE_SIZE = 60;

const keyOf = (picture) => `${picture.path}:${picture.media_type === 'video' ? (picture.timestamp_seconds ?? 0) : ''}`;

const PictureCell = memo(function PictureCell({ picture, index, isCover, canEdit, busy, onOpen, onCover }) {
  const { t } = useTranslation('characters');
  return (
    <div className={cn('group/p relative aspect-[3/4] overflow-hidden rounded-xl bg-gray-100 dark:bg-neutral-800', isCover && 'ring-[3px] ring-indigo-500')}>
      <button
        type="button"
        onClick={() => onOpen(index)}
        aria-label={t('pictures.open', { number: index + 1 })}
        className="block h-full w-full cursor-zoom-in"
      >
        <CharacterThumb preview={picture} />
      </button>
      {isCover ? (
        <span className="absolute left-2 top-2 inline-flex items-center gap-1 rounded-md bg-indigo-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
          <Check className="h-3 w-3" strokeWidth={3} aria-hidden="true" />
          {t('cover.tag')}
        </span>
      ) : canEdit && (
        <button
          type="button"
          onClick={() => onCover(picture)}
          disabled={busy}
          // On hover and focus, always on a touch screen (which has no hover)
          className="absolute inset-x-2 bottom-2 inline-flex items-center justify-center gap-1 rounded-lg bg-black/60 px-2 py-1.5 text-[11px] font-semibold text-white opacity-0 transition-opacity hover:bg-black/80 focus-visible:opacity-100 group-hover/p:opacity-100 disabled:cursor-not-allowed max-sm:min-h-10 [@media(hover:none)]:opacity-100"
        >
          <ImageIcon className="h-3.5 w-3.5" aria-hidden="true" />
          {t('cover.use')}
        </button>
      )}
    </div>
  );
});

/**
 * Every picture of one character, in the window in place of the list: a grid of 3:4 pictures, the cover ringed and
 * tagged, 60 per request and the next ones when the end comes near. A click opens the picture full size over the
 * window (`onOpenPicture(pictures, index, options)`, stepping through the pictures loaded so far); for whoever may
 * edit, "Use as cover" shows on a picture on hover. `onViewed(picture)`: the full-size view was closed on this one.
 * `refresh`: a number that goes up when the characters of a picture were corrected; the pictures shown are then asked
 * for again (as many as are shown) and replace the grid, so a picture that left the character goes and the count moves.
 */
export function CharacterPicturesPage({ character, name, seriesText, canEdit, onBack, onChanged, refresh, onOpenPicture, onViewed }) {
  const { t } = useTranslation('characters');
  const phrases = usePhrases();
  const cover = useCover({ character, onChanged });
  const [first, setFirst] = useState({ status: 'loading', count: null });
  const [pictures, setPictures] = useState([]);
  const [next, setNext] = useState(null);
  const [more, setMore] = useState('idle'); // 'idle' | 'loading' | 'failed'
  const [attempt, setAttempt] = useState(0);
  const [sentinel, setSentinel] = useState(null);
  const nextRef = useRef(null);
  const askingRef = useRef(false);
  const epochRef = useRef(0); // goes up when the grid was replaced by a fresh load

  useEscapeKey(true, onBack);
  useBackToClose(true, onBack);

  const id = character.id;
  useEffect(() => {
    let current = true;
    askingRef.current = false;
    setFirst((previous) => ({ ...previous, status: 'loading' }));
    setPictures([]);
    setNext(null);
    nextRef.current = null;
    setMore('idle');
    fetchCharacterPictures(id, 0, PAGE_SIZE).then((result) => {
      if (!current) return;
      const results = Array.isArray(result.data?.results) ? result.data.results : null;
      if (!result.ok || !results) {
        setFirst({ status: 'failed', count: null });
        return;
      }
      const following = Number.isInteger(result.data.next_offset) ? result.data.next_offset : null;
      nextRef.current = following;
      setPictures(results);
      setNext(following);
      setFirst({ status: 'ready', count: Number.isFinite(result.data.count) ? result.data.count : null });
    });
    return () => { current = false; };
  }, [id, attempt]);

  // The characters of a picture were corrected in the full-size view: ask again for as many pictures as are shown and
  // put them in place of the grid, which stays on screen meanwhile. A failed request leaves the grid as it is.
  const statusRef = useRef(first.status);
  const shownRef = useRef(0);
  useEffect(() => {
    statusRef.current = first.status;
    shownRef.current = pictures.length;
  });
  const handledRef = useRef(refresh);
  useEffect(() => {
    if (handledRef.current === refresh) return undefined;
    handledRef.current = refresh;
    // Still loading (or failed): that load starts again, nothing is shown that could be old
    if (statusRef.current !== 'ready') {
      setAttempt((count) => count + 1);
      return undefined;
    }
    let current = true;
    (async () => {
      const wanted = shownRef.current;
      const known = new Set();
      const found = [];
      let offset = 0;
      let following = null;
      let count = null;
      do {
        const result = await fetchCharacterPictures(id, offset, PAGE_SIZE);
        if (!current) return;
        const results = Array.isArray(result.data?.results) ? result.data.results : null;
        if (!result.ok || !results) return;
        for (const picture of results) {
          if (!known.has(keyOf(picture))) {
            known.add(keyOf(picture));
            found.push(picture);
          }
        }
        following = Number.isInteger(result.data.next_offset) ? result.data.next_offset : null;
        count = Number.isFinite(result.data.count) ? result.data.count : null;
        offset = following;
      } while (following !== null && found.length < wanted);
      // An answer to a request for more that was sent before this one is out of date
      epochRef.current += 1;
      nextRef.current = following;
      setPictures(found);
      setNext(following);
      setFirst({ status: 'ready', count });
    })();
    return () => { current = false; };
  }, [id, refresh]);

  const loadMore = useCallback(async () => {
    const offset = nextRef.current;
    if (offset === null || askingRef.current) return;
    askingRef.current = true;
    const epoch = epochRef.current;
    setMore('loading');
    const result = await fetchCharacterPictures(id, offset, PAGE_SIZE);
    askingRef.current = false;
    if (epoch !== epochRef.current) {
      setMore('idle');
      return;
    }
    const results = Array.isArray(result.data?.results) ? result.data.results : null;
    if (!result.ok || !results) {
      setMore('failed');
      return;
    }
    const following = Number.isInteger(result.data.next_offset) ? result.data.next_offset : null;
    nextRef.current = following;
    setNext(following);
    // A new cover moves the order on the server; what is shown already is not shown twice
    setPictures((previous) => {
      const known = new Set(previous.map(keyOf));
      return [...previous, ...results.filter((picture) => !known.has(keyOf(picture)))];
    });
    setMore('idle');
  }, [id]);

  // Near the end of the grid: the next page. A new observer reports the sentinel's state at once, so a tall window
  // keeps asking until it is full. Without IntersectionObserver (an old browser) the button below does it.
  const observable = typeof IntersectionObserver !== 'undefined';
  useEffect(() => {
    if (!observable || !sentinel || next === null || more !== 'idle') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) loadMore();
    }, { rootMargin: '600px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [observable, sentinel, next, more, loadMore]);

  const open = useCallback((index) => {
    onOpenPicture?.(pictures, index, {
      canSetCover: canEdit,
      isCover: cover.isCover,
      onSetCover: cover.setCover,
      onClosed: onViewed,
    });
  }, [onOpenPicture, pictures, canEdit, cover.isCover, cover.setCover, onViewed]);

  const total = first.count ?? character.count;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-shrink-0 items-center gap-3 border-b border-gray-100 px-3 py-2 pr-14 dark:border-neutral-800 sm:pl-4 sm:pr-16">
        <button type="button" onClick={onBack} aria-label={t('details.back')} title={t('details.back')} className={iconButton}>
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>
        <div className="min-w-0 flex-1">
          <h3 className="break-words font-bold text-neutral-900 dark:text-white">{name}</h3>
          <p className={cn('break-words text-xs', mutedText)}>
            {phrases.pictures(total)}
            {seriesText && ` · ${seriesText}`}
          </p>
        </div>
      </div>

      <div className="custom-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
        {first.status === 'loading' && <Busy>{t('pictures.loading')}</Busy>}
        {first.status === 'failed' && <Failed onRetry={() => setAttempt((count) => count + 1)}>{t('pictures.failed')}</Failed>}
        {first.status === 'ready' && (
          <>
            {cover.error && <p role="alert" className={cn('mb-3', errorText)}>{cover.error}</p>}
            <div className="grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-2 sm:grid-cols-[repeat(auto-fill,minmax(120px,1fr))]">
              {pictures.map((picture, index) => (
                <PictureCell
                  key={keyOf(picture)}
                  picture={picture}
                  index={index}
                  isCover={isSamePicture(cover.cover, picture)}
                  canEdit={canEdit}
                  busy={cover.busy}
                  onOpen={open}
                  onCover={cover.setCover}
                />
              ))}
            </div>
            {next !== null && more === 'idle' && <div ref={setSentinel} aria-hidden="true" className="h-px" />}
            {more === 'loading' && <Busy>{t('pictures.loading')}</Busy>}
            {next !== null && (more === 'failed' || (!observable && more === 'idle')) && (
              <div role={more === 'failed' ? 'alert' : undefined} className="mt-4 flex flex-wrap items-center justify-center gap-3">
                {more === 'failed' && <p className={errorText}>{t('pictures.failed')}</p>}
                <button type="button" onClick={loadMore} className={plainButton}>
                  {more === 'failed' ? t('common:retry') : t('pictures.more')}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
