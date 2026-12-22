import { ScanFace, Sparkles, UserRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';

/**
 * Under the photo of the full-size view: the people in it as chips, and "Show faces". `people` is what
 * useLightboxPeople returns. A click on a name calls `onShowPerson(person)`. Renders nothing for an item that has no
 * people part, and for a viewer when nobody in the photo is named.
 */
export const LightboxPeople = ({ people: state, onShowPerson, uiTheme }) => {
  const { t } = useTranslation('media');
  const { eligible, canEdit, show, toggle, people, faces, loading, failed } = state;
  if (!eligible || (!canEdit && people.length === 0)) return null;

  const modern = uiTheme === 'modern';
  const chip = cn(
    'inline-flex min-h-10 items-center gap-1.5 border px-3 text-sm sm:min-h-8',
    modern
      ? 'rounded-full border-white/20 bg-white/10 text-neutral-100'
      : 'rounded-none border-white bg-black font-mono text-white'
  );
  const hoverable = modern ? 'hover:bg-white/20' : 'hover:underline';

  let status = null;
  if (loading) status = t('faces.loading');
  else if (failed) status = t('faces.failed');
  else if (faces && faces.length === 0) status = t('faces.none');

  return (
    <div
      role="group"
      aria-label={t('faces.groupLabel')}
      className="mb-2 flex flex-wrap items-center justify-center gap-1.5 px-4"
    >
      {people.map((person) => {
        const auto = person.source === 'auto';
        const Icon = auto ? Sparkles : UserRound;
        return (
          <button
            key={person.id ?? `name:${person.name}`}
            type="button"
            data-testid="lightbox-person"
            data-source={person.source}
            disabled={!person.id}
            title={auto ? t('people:source.auto') : undefined}
            onClick={() => onShowPerson?.(person)}
            className={cn(chip, auto && (modern ? 'border-dotted border-white/50' : 'border-dotted'), hoverable)}
          >
            <Icon className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words text-left">{person.name}</span>
          </button>
        );
      })}
      <button
        type="button"
        aria-pressed={show}
        onClick={toggle}
        className={cn(chip, hoverable, show && (modern ? 'border-white bg-white/25' : 'bg-white text-black'))}
      >
        <ScanFace className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
        {t('faces.show')}
      </button>
      {/* Always there while faces are shown, so that a screen reader hears what appears in it */}
      {show && (
        <p role="status" className="basis-full text-sm text-neutral-300 empty:hidden">{status}</p>
      )}
    </div>
  );
};
