import { memo, useState } from 'react';
import { Check, CircleHelp, Sparkles, UserRound } from 'lucide-react';
import { cn } from '../../utils/cn';
import { Tick } from '../characters/window/CharacterThumb';
import { faceCropUrl } from './peopleRequests';
import { useSourceText } from './peopleText';

// `side`: the size asked from the crop route (96 or 224 px).
const SIZES = {
  card: { side: 224, box: 'aspect-square w-full rounded-xl' },
  grid: { side: 224, box: 'aspect-square w-full rounded-xl' },
  row: { side: 96, box: 'h-12 w-12 flex-shrink-0 rounded-lg' },
};

const SOURCE_ICONS = { you: Check, auto: Sparkles, maybe: CircleHelp };

// The picture of a face filling its parent, or a person's icon when there is no face or it does not load.
export const FacePicture = ({ faceId, side, alt = '' }) => {
  const url = faceId ? faceCropUrl(faceId, side) : null;
  const [failedUrl, setFailedUrl] = useState(null);
  if (!url || failedUrl === url) {
    return (
      <span
        role={alt ? 'img' : undefined}
        aria-label={alt || undefined}
        data-testid="face-no-picture"
        className="flex h-full w-full items-center justify-center text-neutral-400 dark:text-neutral-500"
      >
        <UserRound className="h-1/2 w-1/2" aria-hidden="true" />
      </span>
    );
  }
  return (
    <img
      loading="lazy"
      alt={alt}
      draggable={false}
      src={url}
      onError={() => setFailedUrl(url)}
      className="h-full w-full object-cover"
    />
  );
};

/**
 * A square picture of one face.
 *  - `size`: 'card', 'grid' (both fill their column) or 'row' (48 px)
 *  - `name`: its accessible name (of the button with `onOpen`, else of the picture); '' for a decoration
 *  - `onOpen`: makes the picture a button
 *  - `onTick`: a tick in the corner, `ticked` or not, with the name `tickLabel`; it shows on hover and focus, always on
 *    a touch screen, and always with `tickShown`; `tickDisabled` blocks ticking it
 *  - `source`: 'you', 'auto' or 'maybe', a badge that says who says so
 *  - `children`: more things laid over the picture
 */
export const FaceTile = memo(function FaceTile({
  faceId, size = 'grid', name = '', onOpen, ticked = false, onTick, tickLabel, tickShown = false, tickDisabled = false,
  source, className, children,
}) {
  const sourceText = useSourceText();
  const { side, box } = SIZES[size] ?? SIZES.grid;
  const SourceIcon = SOURCE_ICONS[source];
  const picture = <FacePicture faceId={faceId} side={side} alt={onOpen ? '' : name} />;

  return (
    <span className={cn('group/face relative block min-w-0', size === 'row' && 'flex-shrink-0', className)}>
      <span className={cn('relative block overflow-hidden bg-gray-100 dark:bg-neutral-800', box, ticked && 'ring-[3px] ring-indigo-500')}>
        {onOpen ? (
          <button type="button" onClick={onOpen} aria-label={name} className="block h-full w-full cursor-zoom-in">
            {picture}
          </button>
        ) : picture}
      </span>
      {onTick && (
        <button
          type="button"
          aria-pressed={ticked}
          aria-label={tickLabel}
          title={tickLabel}
          disabled={tickDisabled}
          onClick={onTick}
          className={cn(
            'absolute left-0.5 top-0.5 z-10 flex h-10 w-10 items-center justify-center rounded-lg transition-opacity focus-visible:opacity-100 disabled:cursor-not-allowed disabled:opacity-40 sm:h-8 sm:w-8',
            ticked || tickShown ? 'opacity-100' : 'opacity-0 group-hover/face:opacity-100 [@media(hover:none)]:opacity-100'
          )}
        >
          <Tick on={ticked} />
        </button>
      )}
      {SourceIcon && (
        <span
          title={sourceText(source)}
          data-testid={`face-source-${source}`}
          className="pointer-events-none absolute bottom-1 left-1 flex h-5 w-5 items-center justify-center rounded-md bg-black/60 text-white"
        >
          <SourceIcon className="h-3 w-3" aria-hidden="true" />
        </span>
      )}
      {children}
    </span>
  );
});
