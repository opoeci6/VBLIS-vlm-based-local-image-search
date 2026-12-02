import { useCallback, useEffect, useRef, useState } from 'react';
import { requestJson } from '../utils/serverRequest';

// Where the AI models are downloaded from (GET and POST /settings/download-source, owner only): Hugging Face,
// the hf-mirror.com mirror, or a custom https address. Separate from the runtime pack's download source (the
// Windows app's AI engine section). It reads once when mounted and never polls; mount it only while Settings is open.
//   source    { source: 'huggingface' | 'hf-mirror' | 'custom', url, endpoint }, or null until it is read
//   isSaving  a save is in flight
//   error     a sentence for the last refused or failed save (the server's own text for an invalid address), or null
//   saved     the last save went through
//   save      ({ source, url }) -> true when saved; `url` only matters for 'custom'
//   resetOutcome  forgets the last error / confirmation (the user edits the form again)
export const useModelDownloadSource = () => {
  const [source, setSource] = useState(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState(null);
  const [saved, setSaved] = useState(false);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    (async () => {
      const result = await requestJson('GET', '/settings/download-source');
      if (isMountedRef.current && result.ok && result.data) setSource(result.data);
    })();
    return () => { isMountedRef.current = false; };
  }, []);

  const save = useCallback(async ({ source: kind, url }) => {
    setIsSaving(true);
    setError(null);
    setSaved(false);
    const result = await requestJson('POST', '/settings/download-source', { source: kind, url: kind === 'custom' ? url : null });
    if (!isMountedRef.current) return false;
    setIsSaving(false);
    if (result.ok && result.data) {
      setSource(result.data);
      setSaved(true);
      return true;
    }
    setError(result.message);
    return false;
  }, []);

  const resetOutcome = useCallback(() => {
    setError(null);
    setSaved(false);
  }, []);

  return { source, isSaving, error, saved, save, resetOutcome };
};
