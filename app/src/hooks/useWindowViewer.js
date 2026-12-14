import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { isSamePicture } from '../utils/samePicture';

/**
 * The full-size view (MediaLightbox) opened from the Characters window: from a belt or from the page of all pictures.
 * The window gives the pictures to step through and what the view does besides showing them:
 *  `open(pictures, index, { canSetCover, isCover(picture), onSetCover(picture), onClosed(lastPicture),
 *  onCharactersChanged(path, characters, maybe) })`.
 * The view itself is the app's one (`selectedImage`); this keeps what belongs to the window while it is open:
 *  - `items`: the pictures to step through (null when the view was not opened from the window);
 *  - `extraAction`: the lightbox's "Use as cover" button, or its "Cover" mark on the picture that is the cover (null
 *    for a viewer, who may not choose covers);
 *  - `onClosed` runs when the view has closed, however it closed, with the picture that was shown last;
 *  - `charactersChanged(path, characters, maybe)`: the user corrected the characters of a picture in the view;
 *  - `active`: the view was opened from the window.
 */
export function useWindowViewer(selectedImage, setSelectedImage) {
  const { t } = useTranslation('characters');
  const [viewer, setViewer] = useState(null);
  // The picture chosen as the cover in this view: the window's list takes a moment to say so
  const [covered, setCovered] = useState(null);
  const lastRef = useRef(null);
  const askingRef = useRef(false);

  const open = useCallback((items, index, options) => {
    setCovered(null);
    setViewer({ ...options, items });
    setSelectedImage(items[index]);
  }, [setSelectedImage]);

  useEffect(() => {
    if (selectedImage) {
      lastRef.current = selectedImage;
    } else if (viewer) {
      viewer.onClosed?.(lastRef.current);
      setViewer(null);
      setCovered(null);
    }
  }, [selectedImage, viewer]);

  const extraAction = useMemo(() => {
    if (!viewer?.canSetCover || !selectedImage) return null;
    const isCover = covered ? isSamePicture(covered, selectedImage) : viewer.isCover(selectedImage);
    if (isCover) return { label: t('cover.tag'), done: true };
    return {
      label: t('cover.use'),
      onClick: async () => {
        if (askingRef.current) return;
        askingRef.current = true;
        const done = await viewer.onSetCover(selectedImage);
        askingRef.current = false;
        if (done) setCovered(selectedImage);
      },
    };
  }, [viewer, selectedImage, covered, t]);

  // What the view tells (path, the picture's characters, its suggestions) goes on to the window
  const charactersChanged = useCallback((...changed) => viewer?.onCharactersChanged?.(...changed), [viewer]);

  return { items: viewer?.items ?? null, open, extraAction, charactersChanged, active: viewer !== null };
}
