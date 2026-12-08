import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';

// A sentence for a refused change of the anime characters: by the error `code` of the backend when there is a
// sentence for it here, else the message that requestJson made (the read-only sentence, the network sentence, the
// server's own text), else a general one. `t` is the translate function of the settings namespace.
export const failureText = (t, failure) => {
  switch (failure?.code) {
    case 'duplicate_name': return t('animeCharacters.errors.duplicateName');
    case 'not_ready': return t('animeCharacters.errors.notReady');
    case 'unavailable': return t('animeCharacters.errors.unavailable');
    default: return failure?.message || t('animeCharacters.errors.generic');
  }
};

// Runs a change (an action of useAnimeCharacters) and keeps the sentence of its failure for display.
// `run(action)` resolves to true when the change was made; `error` is the sentence, or null.
export const useActionError = () => {
  const { t } = useTranslation('settings');
  const [error, setError] = useState(null);
  const run = useCallback(async (action) => {
    setError(null);
    const result = await action();
    if (!result?.ok) setError(failureText(t, result));
    return Boolean(result?.ok);
  }, [t]);
  return { error, run, clearError: useCallback(() => setError(null), []) };
};

// 0 to 100 from two counts, or null when the total is not known.
export const percentOf = (done, total) => (
  Number(total) > 0 ? Math.min(100, Math.max(0, Math.round((Number(done) / Number(total)) * 100))) : null
);
