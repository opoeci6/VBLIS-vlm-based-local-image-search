import { memo } from 'react';
import { EyeOff, Loader2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useRenderSteps } from '../../../hooks/useRenderSteps';
import { cn } from '../../../utils/cn';
import { formatNumber } from '../../../utils/formatters';
import { CharacterThumb } from './CharacterThumb';
import { errorText, mutedText, plainButton } from './windowStyles';
import { usePhrases } from './windowText';

export const Busy = ({ children }) => (
  <p role="status" className={cn('flex items-center justify-center gap-2 py-12 text-sm', mutedText)}>
    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
    {children}
  </p>
);

export const Failed = ({ children, onRetry }) => {
  const { t } = useTranslation('characters');
  return (
    <div role="alert" className="flex flex-col items-center gap-3 py-12 text-center">
      <p className={errorText}>{children}</p>
      <button type="button" onClick={onRetry} className={plainButton}>{t('common:retry')}</button>
    </div>
  );
};

// Up to four pictures of a group, in a square
export const Collage = ({ pictures }) => {
  const shown = (pictures ?? []).slice(0, 4);
  return (
    <span className="grid aspect-square w-full grid-cols-2 grid-rows-2 gap-0.5 overflow-hidden rounded-xl bg-gray-100 dark:bg-neutral-800">
      {shown.map((picture, index) => (
        <span key={picture.path} className={cn('block min-h-0 overflow-hidden', shown.length === 3 && index === 0 && 'row-span-2')}>
          <CharacterThumb preview={picture} />
        </span>
      ))}
    </span>
  );
};

// A group as a card: up to four of its pictures and how many there are.
const GroupCard = memo(function GroupCard({ group, onOpen }) {
  const { t } = useTranslation('characters');
  const { pictures } = usePhrases();
  return (
    <button
      type="button"
      onClick={() => onOpen(group.id)}
      aria-label={t('unknown.openGroup', { pictures: pictures(group.count) })}
      className="group/g block min-w-0 rounded-xl text-left outline-none focus-visible:ring-4 focus-visible:ring-indigo-500/30"
    >
      <Collage pictures={group.pictures} />
      <span className="mt-1.5 flex items-center justify-between px-0.5">
        <span className={cn('text-xs', mutedText)}>{pictures(group.count)}</span>
        <span className="text-xs font-semibold text-indigo-600 opacity-0 transition-opacity focus-visible:opacity-100 group-hover/g:opacity-100 dark:text-indigo-400 [@media(hover:none)]:opacity-100">
          {t('unknown.name')}
        </span>
      </span>
    </button>
  );
});

/**
 * The Unrecognized section: what it is, how many pictures the user hid (with the way to them: `onShowHidden`), and
 * the groups of pictures that look alike. `unknown` is the result of useUnknownGroups.
 */
export function UnknownSection({ unknown, onOpen, onShowHidden }) {
  const { t } = useTranslation('characters');
  const { pictures, groups } = usePhrases();
  const { loaded, status, message } = unknown;
  const { limit, hasMore, sentinelRef } = useRenderSteps(unknown.groups.length, 'groups');

  if (!loaded) {
    return status === 'failed'
      ? <Failed onRetry={unknown.reload}>{t('unknown.failed')}</Failed>
      : <Busy>{t('unknown.loading')}</Busy>;
  }
  return (
    <div aria-busy={status === 'loading'} className={cn(status === 'loading' && 'opacity-60 transition-opacity')}>
      {status === 'failed' && (
        <div role="alert" className="mb-4 flex flex-wrap items-center gap-3">
          <p className={errorText}>{message || t('unknown.failed')}</p>
          <button type="button" onClick={unknown.reload} className={plainButton}>{t('common:retry')}</button>
        </div>
      )}
      {unknown.hidden > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
          <p className={cn('flex items-center gap-1.5 text-sm', mutedText)}>
            <EyeOff className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
            {t('unknown.hidden', { count: unknown.hidden, formatted: formatNumber(unknown.hidden) })}
          </p>
          <button type="button" onClick={onShowHidden} className={plainButton}>{t('unknown.seeHidden')}</button>
        </div>
      )}
      {unknown.groups.length > 0 ? (
        <>
          <p className={cn('mb-4 max-w-2xl text-sm', mutedText)}>
            {t('unknown.intro', { pictures: pictures(unknown.grouped), groups: groups(unknown.groups.length) })}
          </p>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(136px,1fr))] gap-x-3 gap-y-4 sm:grid-cols-[repeat(auto-fill,minmax(160px,1fr))]">
            {unknown.groups.slice(0, limit).map((group) => <GroupCard key={group.id} group={group} onOpen={onOpen} />)}
          </div>
          {hasMore && <div ref={sentinelRef} aria-hidden="true" className="h-px" />}
        </>
      ) : (
        <p className={cn('py-12 text-center text-sm', mutedText)}>{t('unknown.empty')}</p>
      )}
    </div>
  );
}
