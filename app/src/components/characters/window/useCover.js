import { useCallback, useEffect, useRef, useState } from 'react';
import { isSamePicture } from '../../../utils/samePicture';
import { setCharacterCover } from './characterRequests';
import { useFailureText } from './windowText';

/**
 * The cover of one character, for the belt and the page of all pictures: which picture is the cover, and a way to
 * choose another. The cover is the character's `preview`; a cover just chosen counts at once, before the list has
 * loaded again (`onChanged()` makes it load). `cover` is the picture now (compare with isSamePicture while drawing).
 * `setCover(picture)` answers { ok: true } or { ok: false, text }. `isCover(picture)` keeps its identity and always
 * answers for the latest cover, so a full-size view that was opened earlier stays right.
 */
export function useCover({ character, onChanged }) {
  const failureText = useFailureText();
  const [chosen, setChosen] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const coverRef = useRef(null);
  const current = chosen ?? character.preview;
  useEffect(() => {
    coverRef.current = current;
  });
  // The list has caught up: from then on the preview is the truth again.
  useEffect(() => {
    if (chosen && isSamePicture(character.preview, chosen)) setChosen(null);
  }, [character.preview, chosen]);

  const isCover = useCallback((picture) => isSamePicture(coverRef.current, picture), []);

  const id = character.id;
  const changedRef = useRef(onChanged);
  useEffect(() => {
    changedRef.current = onChanged;
  });
  const setCover = useCallback(async (picture) => {
    setBusy(true);
    setError('');
    const result = await setCharacterCover(id, picture);
    setBusy(false);
    if (!result.ok) {
      const text = failureText(result);
      setError(text);
      return { ok: false, text };
    }
    // The answer says which frame became the cover (a video's nearest one)
    const preview = result.data?.preview;
    setChosen(preview?.path ? preview : picture);
    changedRef.current?.();
    return { ok: true };
  }, [id, failureText]);

  return { cover: current, isCover, setCover, busy, error };
}
