import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../../../utils/formatters';

// A sentence for a refused request (what requestJson answers): by the error `code` when there is a sentence for it
// here, else the message requestJson made (the read-only sentence, the network sentence, the server's own text),
// else a general one.
export function useFailureText() {
  const { t } = useTranslation('characters');
  return useCallback((failure) => {
    switch (failure?.code) {
      case 'duplicate_name': return t('errors.duplicateName');
      case 'not_ready': return t('errors.notReady');
      case 'unavailable': return t('errors.unavailable');
      case 'not_found': return t('errors.notFound');
      default: return failure?.message || t('errors.generic');
    }
  }, [t]);
}

// "N pictures" and "N groups", the phrases that sentences are built around.
export function usePhrases() {
  const { t } = useTranslation('characters');
  return {
    pictures: (count) => t('count.pictures', { count, formatted: formatNumber(count) }),
    groups: (count) => t('count.groups', { count, formatted: formatNumber(count) }),
  };
}
