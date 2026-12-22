import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../../utils/formatters';
import { assignFaces, hideFaces, inBatches, refuseFaces } from './peopleRequests';

/**
 * What can be done with the faces of a group, each as the `send` and `message` of usePeopleActions' `run`. `faces` is a
 * list of face ids, or a function that answers { ok: true, ids } (or a refusal) when they have to be asked for first.
 *  - `name(faces, target, label)`: `target` { person_id } or { name }, `label` the name shown
 *  - `refuse(faces, person)`: they are not this person
 *  - `hide(faces)`
 */
export function useGroupActions() {
  const { t } = useTranslation('people');
  return useMemo(() => {
    const request = (faces, send, message) => {
      let count = 0;
      return {
        send: async () => {
          const found = Array.isArray(faces) ? { ok: true, ids: faces } : await faces();
          if (!found.ok) return found;
          count = found.ids.length;
          return inBatches(found.ids, send);
        },
        message: (data) => message(data, { count, formatted: formatNumber(count) }),
      };
    };
    return {
      name: (faces, target, label) => request(
        faces,
        // A new name is created by the first request; the others add to that person
        (ids, made) => assignFaces(ids, made?.id ? { person_id: made.id } : target),
        (data, amount) => {
          const name = data?.person?.name ?? label;
          return data?.created ? t('toast.named', { ...amount, name }) : t('toast.added', { ...amount, name });
        },
      ),
      refuse: (faces, person) => request(
        faces,
        (ids) => refuseFaces(ids, person.id),
        (_, amount) => t('toast.notThem', { ...amount, name: person.name }),
      ),
      hide: (faces) => request(faces, hideFaces, (_, amount) => t('toast.hidden', amount)),
    };
  }, [t]);
}
