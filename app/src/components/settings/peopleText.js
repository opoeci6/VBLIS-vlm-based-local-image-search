import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';

// A sentence for a refused change of People in photos: by the error `code` of the backend when there is a
// sentence for it here, else the message that requestJson made, else a general one. `t` is the translate function
// of the settings namespace.
const failureText = (t, failure) => {
  switch (failure?.code) {
    case 'not_ready': return t('people.errors.notReady');
    case 'unavailable': return t('people.errors.unavailable');
    default: return failure?.message || t('people.errors.generic');
  }
};

// Runs a change (an action of usePeople) and keeps the sentence of its failure for display.
// `run(action)` resolves to true when the change was made; `error` is the sentence, or null.
export const usePeopleActionError = () => {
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
