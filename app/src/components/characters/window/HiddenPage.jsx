import { useState } from 'react';
import { ArrowLeft, Eye } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useBackToClose } from '../../../hooks/useBackToClose';
import { useEscapeKey } from '../../../hooks/useEscapeKey';
import { useLatestJson } from '../../../hooks/useLatestJson';
import { useRenderSteps } from '../../../hooks/useRenderSteps';
import { cn } from '../../../utils/cn';
import { formatNumber } from '../../../utils/formatters';
import { Busy, Collage, Failed } from './UnknownSection';
import { unhidePictures } from './characterRequests';
import { errorText, iconButton, mutedText, plainButton } from './windowStyles';
import { useFailureText, usePhrases } from './windowText';

const NONE = Object.freeze([]);
// The backend's id of the hidden pictures that are in no group
const OTHERS = 'others';

/**
 * The pictures the user hid from Unrecognized, in groups of look-alikes (the rest in one entry), each with a button to
 * show it again, and one to show all of them again. `onChanged()` after a change: the groups of Unrecognized load again.
 * Esc and Back go back to them.
 */
export function HiddenPage({ onBack, onChanged, setToast }) {
  const { t } = useTranslation('characters');
  const failureText = useFailureText();
  const { pictures } = usePhrases();
  const hidden = useLatestJson('/characters/unknown/hidden', true);
  const groups = Array.isArray(hidden.data?.groups) ? hidden.data.groups : NONE;
  const total = Number(hidden.data?.pictures) || 0;
  // The id of the entry being shown again, 'all', or null
  const [busy, setBusy] = useState(null);
  const [error, setError] = useState('');
  const { limit, hasMore, sentinelRef } = useRenderSteps(groups.length, 'hidden');

  useEscapeKey(true, onBack);
  useBackToClose(true, onBack);

  // `entry` null: all of them
  const show = async (entry) => {
    const paths = entry ? entry.pictures.map((picture) => picture.path) : undefined;
    const count = entry ? entry.count : total;
    setBusy(entry ? entry.id : 'all');
    setError('');
    const result = await unhidePictures(paths);
    setBusy(null);
    if (!result.ok) {
      setError(failureText(result));
      return;
    }
    setToast?.({ message: t('hidden.shown', { count, formatted: formatNumber(count) }), type: 'success' });
    onChanged();
    if (entry) hidden.reload();
    else onBack();
  };

  let body;
  if (hidden.data === null) {
    body = hidden.status === 'failed'
      ? <Failed onRetry={hidden.reload}>{t('hidden.failed')}</Failed>
      : <Busy>{t('hidden.loading')}</Busy>;
  } else if (groups.length === 0) {
    body = <p className={cn('py-12 text-center text-sm', mutedText)}>{t('hidden.empty')}</p>;
  } else {
    body = (
      <>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-x-3 gap-y-5 sm:grid-cols-[repeat(auto-fill,minmax(160px,1fr))]">
          {groups.slice(0, limit).map((entry) => (
            <div key={entry.id} className="min-w-0">
              <Collage pictures={entry.pictures} />
              <p className={cn('mt-1.5 truncate px-0.5 text-xs', mutedText)}>
                {entry.id === OTHERS ? t('hidden.others', { pictures: pictures(entry.count) }) : pictures(entry.count)}
              </p>
              <button type="button" onClick={() => show(entry)} disabled={busy !== null} className={cn(plainButton, 'mt-1.5 w-full')}>
                <Eye className="h-4 w-4" aria-hidden="true" />
                {t('hidden.showAgain')}
              </button>
            </div>
          ))}
        </div>
        {hasMore && <div ref={sentinelRef} aria-hidden="true" className="h-px" />}
      </>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-gray-100 px-3 py-2 pr-14 dark:border-neutral-800 sm:pl-4 sm:pr-16">
        <button type="button" onClick={onBack} aria-label={t('unknown.backToGroups')} title={t('unknown.backToGroups')} className={iconButton}>
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-bold text-neutral-900 dark:text-white">{t('hidden.title')}</h3>
          <p className={cn('text-xs', mutedText)}>{t('hidden.hint')}</p>
        </div>
        {groups.length > 0 && (
          <button type="button" onClick={() => show(null)} disabled={busy !== null} className={plainButton}>
            <Eye className="h-4 w-4" aria-hidden="true" />
            {t('hidden.showAll')}
          </button>
        )}
      </div>
      <div aria-busy={hidden.status === 'loading'} className="custom-scrollbar min-h-0 flex-1 overflow-y-auto p-4">
        {error && <p role="alert" className={cn(errorText, 'mb-4')}>{error}</p>}
        {body}
      </div>
    </div>
  );
}
