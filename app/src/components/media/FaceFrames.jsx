import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';
import { clampBox, drawnRect, placeLabels } from './faceGeometry';

const sameRect = (a, b) => (
  a === b || Boolean(a && b) && ['left', 'top', 'width', 'height'].every((key) => Math.abs(a[key] - b[key]) < 0.5)
);

// Where the picture of `photo` (an <img> with object-contain) is drawn, relative to the element it is positioned in.
// Null until the picture of `url` has loaded. offset* leave out transforms, so the zoom-in of the view does not count.
function useDrawnRect(photo, url) {
  const [rect, setRect] = useState(null);
  const measure = useCallback(() => {
    if (!photo) return;
    const loaded = photo.getAttribute('src') === url && photo.complete && photo.naturalWidth > 0;
    const next = loaded ? drawnRect(
      { left: photo.offsetLeft, top: photo.offsetTop, width: photo.offsetWidth, height: photo.offsetHeight },
      { width: photo.naturalWidth, height: photo.naturalHeight }
    ) : null;
    setRect((previous) => (sameRect(previous, next) ? previous : next));
  }, [photo, url]);

  // After every render: the names and lines under the photo move it
  useLayoutEffect(measure);
  useEffect(() => {
    if (!photo) return undefined;
    photo.addEventListener('load', measure);
    window.addEventListener('resize', measure);
    let observer = null;
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(measure);
      // Its own size, and that of everything around it that can push it
      const parent = photo.parentElement;
      for (const element of parent ? [parent, ...parent.children] : [photo]) observer.observe(element);
    }
    return () => {
      photo.removeEventListener('load', measure);
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [photo, measure]);
  return rect;
}

// A part of the photo as a CSS length, without the noise of binary fractions
const percent = (part) => `${Math.round(part * 1e6) / 1e4}%`;

// Whether the pointer is over the photo (the layer itself takes no pointer events, so its rectangle is asked)
function usePointerOver(layerRef) {
  const [over, setOver] = useState(false);
  useEffect(() => {
    const look = (event) => {
      const bounds = layerRef.current?.getBoundingClientRect();
      setOver(Boolean(bounds)
        && event.clientX >= bounds.left && event.clientX <= bounds.left + bounds.width
        && event.clientY >= bounds.top && event.clientY <= bounds.top + bounds.height);
    };
    window.addEventListener('pointermove', look);
    window.addEventListener('pointerdown', look);
    return () => {
      window.removeEventListener('pointermove', look);
      window.removeEventListener('pointerdown', look);
    };
  }, [layerRef]);
  return over;
}

// A light line with a dark edge on both sides, so that it shows on a bright and on a dark photo
const EDGE = 'border-white shadow-[0_0_0_1px_rgba(0,0,0,0.8),inset_0_0_0_1px_rgba(0,0,0,0.8)]';

const kindOf = (face) => {
  if (face.hidden) return 'hidden';
  if (face.person) return 'named';
  return face.clear ? 'unnamed' : 'unclear';
};

const FRAME_LOOK = {
  named: 'border-2 border-solid',
  unnamed: 'border-2 border-dashed',
  unclear: 'border border-solid',
  hidden: 'border border-dotted',
};

/**
 * Frames over the photo for `faces` (of GET /people/in-photo, in reading order). `photo` is the <img>, `url` the
 * picture it should show. The layer lies exactly over the drawn picture and takes no pointer events; only the frames
 * do, so swipes and clicks beside them go where they went before. `onFace(face, element)`: a frame was chosen;
 * `openId`: the face whose panel is open.
 */
export const FaceFrames = ({ photo, url, faces, onFace, openId = null, opensPanel = false, uiTheme }) => {
  const { t } = useTranslation('media');
  const rect = useDrawnRect(photo, url);
  const layerRef = useRef(null);
  const pointerOver = usePointerOver(layerRef);
  if (!rect || faces.length === 0) return null;

  const placed = faces.map((face, index) => {
    const box = clampBox(face.box);
    const kind = kindOf(face);
    let text = null;
    if (kind === 'named') text = face.person.name;
    else if (kind === 'unnamed') text = '?';
    return {
      face,
      id: face.id,
      number: index + 1,
      kind,
      box,
      text,
      rect: { left: box.x * rect.width, top: box.y * rect.height, width: box.w * rect.width, height: box.h * rect.height },
    };
  });
  const labels = placeLabels(placed.filter((entry) => entry.kind !== 'hidden'), rect);
  // A smaller face lies over a larger one, so that it can still be chosen
  const bySize = [...placed].sort((a, b) => b.box.w * b.box.h - a.box.w * a.box.h).map((entry) => entry.id);

  const nameOf = (entry) => {
    if (entry.kind === 'hidden') return t('faces.hiddenName');
    return entry.face.person?.name ?? t('faces.noName');
  };

  return (
    <div
      ref={layerRef}
      data-testid="face-layer"
      className="pointer-events-none absolute z-10"
      style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
    >
      {placed.map((entry) => {
        const { face, box, kind } = entry;
        const label = labels.get(face.id);
        const revealed = kind !== 'hidden' || pointerOver || openId === face.id;
        return (
          <button
            key={face.id}
            type="button"
            data-testid="face-frame"
            data-kind={kind}
            aria-label={t('faces.label', { number: entry.number, total: placed.length, name: nameOf(entry) })}
            aria-haspopup={opensPanel ? 'dialog' : undefined}
            aria-expanded={opensPanel ? openId === face.id : undefined}
            onClick={(event) => {
              event.stopPropagation();
              onFace(face, event.currentTarget);
            }}
            className={cn(
              // `face-frame`: the Terminal theme makes every other button opaque (index.css)
              'face-frame absolute cursor-pointer outline-none focus-visible:ring-4 focus-visible:ring-indigo-400',
              uiTheme === 'modern' ? 'rounded-lg' : 'rounded-none',
              FRAME_LOOK[kind],
              EDGE,
              revealed ? 'pointer-events-auto' : 'opacity-0 focus-visible:opacity-100'
            )}
            style={{
              left: percent(box.x),
              top: percent(box.y),
              width: percent(box.w),
              height: percent(box.h),
              zIndex: bySize.indexOf(face.id) + 1,
            }}
          >
            {label && (
              <span
                aria-hidden="true"
                data-testid="face-label"
                className={cn(
                  'absolute block overflow-hidden text-ellipsis whitespace-nowrap bg-black/80 px-1.5 text-center text-xs font-semibold leading-[22px] text-white',
                  uiTheme === 'modern' ? 'rounded-md' : 'border border-white font-mono leading-5'
                )}
                // Relative to the frame's padding box, hence the border
                style={{
                  left: label.left - entry.rect.left - 2,
                  top: label.top - entry.rect.top - 2,
                  width: label.width,
                  height: label.height,
                }}
              >
                {entry.text}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
};
