import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cn } from '../../utils/cn';
import { errorText, inputClass, mutedText, plainButton, primaryButton } from '../characters/window/windowStyles';
import { FaceTile } from './FaceTile';
import { PeoplePanel } from './PeoplePanel';
import { MAX_NAME_LENGTH } from './peopleList';
import { suggestPeople } from './peopleRequests';
import { usePhrases } from './peopleText';

const SUGGESTIONS = 8;
const PAUSE_MS = 150;

// The other people whose name matches `query`, asked for after a short pause. Only the newest answer counts.
function useOtherPeople(query, ownId) {
  const [state, setState] = useState({ status: 'loading', people: [] });
  useEffect(() => {
    let current = true;
    setState((previous) => ({ ...previous, status: 'loading' }));
    const timer = setTimeout(async () => {
      // One more than shown: the person asking may be among them
      const result = await suggestPeople(query.trim(), SUGGESTIONS + 1);
      if (!current) return;
      const people = Array.isArray(result.data?.people) ? result.data.people : null;
      if (!result.ok || !people) setState({ status: 'failed', people: [] });
      else setState({ status: 'ready', people: people.filter((person) => person.id !== ownId).slice(0, SUGGESTIONS) });
    }, PAUSE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, ownId]);
  return state;
}

/**
 * "Merge with…": find the other person, then confirm which of the two names stays. `onMerge(source, into)`: `into`
 * keeps its name and gets the faces of `source`.
 */
export function MergePanel({ person, onMerge, onClose }) {
  const { t } = useTranslation('people');
  const phrases = usePhrases();
  const [query, setQuery] = useState('');
  const [other, setOther] = useState(null);
  const [keepId, setKeepId] = useState(person.id);
  const found = useOtherPeople(query, person.id);

  if (other) {
    const into = keepId === other.id ? other : person;
    const source = into === person ? other : person;
    return (
      <PeoplePanel title={t('merge.confirmTitle', { name: person.name, other: other.name })} role="alertdialog" onClose={onClose}>
        <p className="break-words text-sm text-neutral-800 dark:text-neutral-200">
          {t('merge.confirm', { from: source.name, into: into.name })}
        </p>
        <fieldset>
          <legend className={cn('mb-1 text-xs font-semibold', mutedText)}>{t('merge.keep')}</legend>
          {[person, other].map((choice) => (
            <label key={choice.id} className="flex min-h-10 items-center gap-2 text-sm text-neutral-800 dark:text-neutral-200">
              <input type="radio" name="keep-name" checked={into.id === choice.id} onChange={() => setKeepId(choice.id)} />
              <span className="min-w-0 break-words">{choice.name}</span>
            </label>
          ))}
        </fieldset>
        <div className="flex gap-2">
          <button type="button" autoFocus onClick={() => onMerge(source, into)} className={cn(primaryButton, 'flex-1')}>{t('merge.yes')}</button>
          <button type="button" onClick={onClose} className={cn(plainButton, 'flex-1')}>{t('common:cancel')}</button>
        </div>
      </PeoplePanel>
    );
  }

  return (
    <PeoplePanel title={t('merge.title', { name: person.name })} onClose={onClose}>
      <input
        type="text"
        value={query}
        autoFocus
        autoComplete="off"
        maxLength={MAX_NAME_LENGTH}
        onChange={(event) => setQuery(event.target.value)}
        placeholder={t('toolbar.search')}
        aria-label={t('toolbar.search')}
        className={inputClass}
      />
      {found.status === 'failed' && <p role="alert" className={errorText}>{t('list.failed')}</p>}
      {found.status === 'ready' && found.people.length === 0 && <p className={cn('text-sm', mutedText)}>{t('merge.none')}</p>}
      <ul aria-label={t('merge.found')} className="space-y-1">
        {found.people.map((entry) => (
          <li key={entry.id}>
            <button
              type="button"
              onClick={() => {
                setKeepId(person.id);
                setOther(entry);
              }}
              className="flex min-h-12 w-full items-center gap-3 rounded-xl px-2 py-1 text-left hover:bg-gray-100 dark:hover:bg-neutral-800"
            >
              <FaceTile size="row" faceId={entry.cover} />
              <span className="min-w-0 flex-1 truncate text-sm font-semibold text-neutral-900 dark:text-neutral-100">{entry.name}</span>
              <span className={cn('flex-shrink-0 text-xs', mutedText)}>{phrases.photos(entry.photos)}</span>
            </button>
          </li>
        ))}
      </ul>
    </PeoplePanel>
  );
}
