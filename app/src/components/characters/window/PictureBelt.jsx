import { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Image as ImageIcon, LayoutGrid } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../../utils/cn';
import { CharacterThumb } from './CharacterThumb';
import { fetchCharacterPictures } from './characterRequests';
import { isSamePicture } from '../../../utils/samePicture';
import { useCover } from './useCover';
import { errorText, mutedText, plainButton } from './windowStyles';
import { usePhrases } from './windowText';

// How many pictures the belt holds (the best ones, the cover first): the last place opens all of them.
export const BELT_SIZE = 20;
// How many pictures are asked for when checking which of the belt's are still the character's (the most a request gives)
const CHECK_SIZE = 200;
const STEP = 112; // from the middle to the middle of a neighbour, in pixels
const FAR = 90;   // and from a neighbour to the next one, which is hidden until it slides in
const SWIPE_MIN = 40;
const NONE = Object.freeze([]);
const NO_PICTURE = Object.freeze([null]);

const Arrow = ({ side, onClick }) => {
  const { t } = useTranslation('characters');
  const label = side === 'left' ? t('pictures.previous') : t('pictures.next');
  const Icon = side === 'left' ? ChevronLeft : ChevronRight;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={label}
      // On the edge of the middle picture (176 px wide). The colour is a class of index.css, not a bg-* class.
      className="belt-arrow absolute top-1/2 z-20 flex h-9 w-9 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full text-white shadow-lg transition-colors"
      style={{ left: `calc(50% ${side === 'left' ? '-' : '+'} 88px)` }}
    >
      <Icon className="h-5 w-5" aria-hidden="true" />
    </button>
  );
};

// The last place: four of the pictures as a collage, and the way to all of them.
const AllTile = ({ pictures, count }) => {
  const { t } = useTranslation('characters');
  const phrases = usePhrases();
  return (
    <span className="relative block h-full w-full">
      <span className="grid h-full w-full grid-cols-2 grid-rows-2 gap-0.5">
        {pictures.slice(-4).map((picture) => (
          <span key={`${picture.path}:${picture.timestamp_seconds ?? ''}`} className="block min-h-0 overflow-hidden">
            <CharacterThumb preview={picture} />
          </span>
        ))}
      </span>
      <span className="belt-tile-dim absolute inset-0 flex flex-col items-center justify-center gap-2 px-3 text-center text-sm font-semibold text-white">
        <LayoutGrid className="h-6 w-6" aria-hidden="true" />
        {t('pictures.tile', { pictures: phrases.pictures(count) })}
      </span>
    </span>
  );
};

/**
 * The best pictures of a character on a belt: the one in the middle large, its neighbours smaller and dimmed behind
 * it, and, when the character has more, a last place that opens them all (`onShowAll()`). The pictures come from
 * GET /characters/{id}/pictures when the belt opens, in the order the cover is chosen: the cover first. That order stays
 * while the belt is shown, so choosing a cover moves nothing. While they load, the character's preview stands in the
 * middle.
 *  - A click on a neighbour (or an arrow, an arrow key, a swipe) moves; a click on the middle one or Enter opens it
 *    full size: `onOpenPicture(pictures, index, options)` (see CharactersWindow).
 *  - Under the belt: "N / M", and for whoever may edit, "Use as cover" or the mark that this one is the cover.
 *  - `startPicture`: the picture to start on, when it is on the belt.
 *  - `refresh`: a number that goes up when the characters of a picture were corrected; the belt then drops the
 *    pictures that left the character (see below).
 */
export function PictureBelt({ character, canEdit, onChanged, refresh, onOpenPicture, onShowAll, startPicture }) {
  const { t } = useTranslation('characters');
  const cover = useCover({ character, onChanged });
  const [load, setLoad] = useState({ status: 'loading', pictures: NONE, more: false });
  const [attempt, setAttempt] = useState(0);
  const [at, setAt] = useState(0);
  const startRef = useRef(startPicture);
  const swipeStart = useRef(null);
  const swiped = useRef(false); // a swipe ends with a click, which must not open or move anything

  // Only the character (not its preview) starts a load: a new cover must not reorder the belt.
  const id = character.id;
  const hasPictures = character.count > 0;
  useEffect(() => {
    if (!hasPictures) {
      setLoad({ status: 'ready', pictures: NONE, more: false });
      return undefined;
    }
    let current = true;
    setLoad({ status: 'loading', pictures: NONE, more: false });
    fetchCharacterPictures(id, 0, BELT_SIZE).then((result) => {
      if (!current) return;
      const results = Array.isArray(result.data?.results) ? result.data.results : null;
      if (!result.ok || !results) {
        setLoad({ status: 'failed', pictures: NONE, more: false });
        return;
      }
      const index = startRef.current ? results.findIndex((picture) => isSamePicture(picture, startRef.current)) : -1;
      setAt(Math.max(0, index));
      setLoad({
        status: 'ready',
        pictures: results,
        // More than the belt holds: `count` is all of the files, and the page says whether another one follows.
        more: Number(result.data.count) > results.length && result.data.next_offset !== null,
      });
    });
    return () => { current = false; };
  }, [id, hasPictures, attempt]);

  // The preview stands in until the real pictures are here (or when there are none)
  const preview = character.preview?.path ? character.preview : null;
  const loaded = load.pictures.length > 0;
  const pictures = loaded ? load.pictures : (preview ? [preview] : NONE);
  // A character without a picture still has one place, which shows the person's icon
  const list = pictures.length > 0 ? pictures : NO_PICTURE;
  const tile = loaded && load.more;
  const last = list.length - (tile ? 0 : 1);
  const place = Math.max(0, Math.min(at, last));
  const onTile = tile && place === last;
  const shown = onTile ? null : (list[place] ?? null);
  const go = (index) => setAt(Math.max(0, Math.min(last, index)));

  // What the answer to a correction needs, as it is when the answer comes
  const latestRef = useRef(null);
  useEffect(() => {
    latestRef.current = { load, place, onTile, pictures };
  });

  // The characters of a picture were corrected in the full-size view: a picture that left the character goes off the
  // belt. The others keep their order and the middle one stays the middle one (the next picture takes the place of a
  // middle one that left); a picture that was added is not put on the belt, it is there when the belt opens again. The
  // pictures are asked for again, more of them than the belt holds, since a new cover moves the others in the order.
  const handledRef = useRef(refresh);
  useEffect(() => {
    if (handledRef.current === refresh) return undefined;
    handledRef.current = refresh;
    if (!hasPictures) return undefined;
    const before = latestRef.current.load;
    // Still loading: that load starts again, nothing is shown that could be old
    if (before.status === 'loading') {
      setAttempt((count) => count + 1);
      return undefined;
    }
    if (before.status !== 'ready' || before.pictures.length === 0) return undefined;
    let current = true;
    fetchCharacterPictures(id, 0, CHECK_SIZE).then((result) => {
      if (!current) return;
      const results = Array.isArray(result.data?.results) ? result.data.results : null;
      if (!result.ok || !results) return;
      const { load: now, place: middle, onTile: onTheTile } = latestRef.current;
      if (now.status !== 'ready') return;
      const stays = now.pictures.map((picture) => results.some((found) => isSamePicture(found, picture)));
      const kept = now.pictures.filter((_, index) => stays[index]);
      if (kept.length === now.pictures.length) return;
      const gone = stays.slice(0, middle).filter((stay) => !stay).length;
      setAt(onTheTile ? kept.length : middle - gone);
      setLoad({
        status: 'ready',
        pictures: kept.length > 0 ? kept : NONE,
        more: now.more && Number(result.data.count) > kept.length && (results.length > kept.length || result.data.next_offset !== null),
      });
    });
    return () => { current = false; };
  }, [id, hasPictures, refresh]);

  const open = (index) => {
    if (!pictures[index]) return;
    onOpenPicture?.(pictures, index, {
      canSetCover: canEdit,
      isCover: cover.isCover,
      onSetCover: cover.setCover,
      // Closing the full-size view leaves the belt on the picture that was last shown, when it is on the belt (the
      // belt as it is then: pictures may have left it meanwhile)
      onClosed: (lastPicture) => {
        const found = latestRef.current.pictures.findIndex((picture) => isSamePicture(picture, lastPicture));
        if (found >= 0) setAt(found);
      },
    });
  };
  const activate = () => (onTile ? onShowAll() : open(place));

  const onKeyDown = (event) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      go(place - 1);
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      go(place + 1);
    } else if (event.key === 'Enter' && event.target === event.currentTarget) {
      event.preventDefault();
      activate();
    }
  };
  const onPointerDown = (event) => {
    swipeStart.current = event.clientX;
    swiped.current = false;
  };
  const onPointerUp = (event) => {
    if (swipeStart.current === null) return;
    const dx = event.clientX - swipeStart.current;
    swipeStart.current = null;
    if (Math.abs(dx) > SWIPE_MIN) {
      swiped.current = true;
      go(place + (dx < 0 ? 1 : -1));
    }
  };

  const canChoose = canEdit && character.count >= 2 && shown !== null;
  const isCurrentCover = shown !== null && isSamePicture(cover.cover, shown);

  return (
    <div>
      <div
        tabIndex={0}
        role="group"
        aria-roledescription="carousel"
        aria-label={t('pictures.belt')}
        aria-busy={load.status === 'loading'}
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        // overflow: clip, not hidden: a hidden one can be scrolled sideways by the browser (focus, scroll into view)
        className="relative h-[236px] select-none overflow-clip rounded-xl outline-none focus-visible:ring-4 focus-visible:ring-indigo-500/30"
      >
        {Array.from({ length: last + 1 }, (_, index) => {
          const distance = index - place;
          const far = Math.abs(distance);
          if (far > 2) return null;
          const isTile = tile && index === last;
          const x = distance === 0 ? 0 : Math.sign(distance) * (far === 1 ? STEP : STEP + FAR);
          const scale = distance === 0 ? 1 : far === 1 ? 0.8 : 0.66;
          // Every place is the same element whatever its position, so the picture that leaves the middle slides out
          // instead of being replaced. The neighbours are dimmed by their opacity (a bg-* layer would turn solid in
          // the Terminal style).
          return (
            <button
              key={index}
              type="button"
              tabIndex={-1}
              aria-hidden="true"
              data-testid="belt-place"
              data-place={distance}
              onClick={() => {
                if (swiped.current) {
                  swiped.current = false;
                  return;
                }
                if (distance === 0) activate();
                else go(index);
              }}
              style={{
                transform: `translateX(calc(-50% + ${x}px)) scale(${scale})`,
                zIndex: 10 - far,
                opacity: far >= 2 ? 0 : 1,
              }}
              className={cn(
                'absolute left-1/2 top-0 block h-[235px] w-44 overflow-hidden rounded-xl bg-gray-100 [isolation:isolate] transition-[transform,opacity,box-shadow] duration-300 ease-out motion-reduce:transition-none dark:bg-neutral-800',
                distance === 0 && 'shadow-xl',
                distance === 0 && !isTile && shown && 'cursor-zoom-in'
              )}
            >
              <span className={cn('block h-full w-full overflow-hidden rounded-[inherit] transition-opacity duration-300 motion-reduce:transition-none', distance !== 0 && 'opacity-50 hover:opacity-80')}>
                {isTile ? <AllTile pictures={pictures} count={character.count} /> : <CharacterThumb preview={list[index]} />}
              </span>
            </button>
          );
        })}
        {place > 0 && <Arrow side="left" onClick={() => go(place - 1)} />}
        {place < last && <Arrow side="right" onClick={() => go(place + 1)} />}
      </div>

      {load.status === 'failed' && (
        <div role="alert" className="mt-2 flex flex-wrap items-center gap-2">
          <p className={errorText}>{t('pictures.failed')}</p>
          <button type="button" onClick={() => setAttempt((count) => count + 1)} className={cn(plainButton, 'min-h-8 px-3 py-1')}>{t('common:retry')}</button>
        </div>
      )}

      {character.count >= 2 && load.status !== 'failed' && (
        <div className="mt-2 flex min-h-8 items-center justify-between gap-2">
          {load.status === 'loading' ? (
            <span role="status" className={cn('text-xs', mutedText)}>{t('pictures.loading')}</span>
          ) : (
            <span className={cn('text-xs tabular-nums', mutedText)}>{shown ? t('pictures.position', { current: place + 1, total: list.length }) : ''}</span>
          )}
          {canChoose && (isCurrentCover ? (
            <span className={cn('inline-flex items-center gap-1 px-2 text-xs font-semibold', mutedText)}>
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
              {t('cover.tag')}
            </span>
          ) : (
            <button
              type="button"
              onClick={() => cover.setCover(shown)}
              disabled={cover.busy || load.status !== 'ready'}
              className="inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2 text-xs font-semibold text-indigo-600 hover:bg-indigo-50 disabled:opacity-40 dark:text-indigo-400 dark:hover:bg-indigo-500/15"
            >
              <ImageIcon className="h-3.5 w-3.5" aria-hidden="true" />
              {t('cover.use')}
            </button>
          ))}
        </div>
      )}
      {cover.error && <p role="alert" className={cn('mt-1', errorText)}>{cover.error}</p>}
    </div>
  );
}
