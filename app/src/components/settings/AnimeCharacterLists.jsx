import { useEffect, useRef, useState } from 'react';
import { Pencil, Plus, Trash2, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { CharacterPicker } from '../characters/CharacterPicker';
import { ConfirmBox } from './AnimeCharactersParts';
import { useActionError } from './animeCharactersText';
import { errorClass, inputClass, primaryButton, secondaryButton } from './serverUi';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { characterName } from '../../utils/characterNames';
import { formatNumber } from '../../utils/formatters';

// The two lists of the "Anime characters" section that the user edits: the characters they made, and the names
// they gave to listed characters. Both are read-only on a read-only copy of a library (`readOnly`).

// The backend's limits (api/character_store.py: MAX_NAME_LENGTH, MAX_NAMES).
const MAX_NAME_LENGTH = 80;
const MAX_NAMES = 20;
const NEEDED_FALLBACK = 5;

const subtleClass = 'text-[11px] text-neutral-500 dark:text-neutral-400';
const subheadingClass = 'text-xs font-bold text-neutral-700 dark:text-neutral-300';
const rowClass = 'py-2.5 first:pt-0 last:pb-0';
const iconButton = 'inline-flex h-8 w-8 max-sm:h-10 max-sm:w-10 flex-shrink-0 items-center justify-center rounded-lg text-neutral-500 hover:text-neutral-900 dark:hover:text-white hover:bg-gray-200 dark:hover:bg-neutral-800 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

// The same name, whatever its case or width (the backend judges a duplicate the same way).
const nameKey = (name) => name.normalize('NFKC').toLowerCase();

const isComposing = (event) => event.nativeEvent?.isComposing === true || event.keyCode === 229;

function OwnRow({ item, readOnly, isBusy, onUpdate, onDelete }) {
  const { t } = useTranslation('settings');
  // 'view' | 'edit' | 'delete'
  const [mode, setMode] = useState('view');
  const [name, setName] = useState(item.name);
  const [series, setSeries] = useState(item.series ?? '');
  const { error, run, clearError } = useActionError();
  const nameRef = useRef(null);

  const close = () => {
    clearError();
    setMode('view');
  };
  useEscapeKey(mode === 'edit', close);
  useEffect(() => {
    if (mode === 'edit') nameRef.current?.focus();
  }, [mode]);

  const startEdit = () => {
    clearError();
    setName(item.name);
    setSeries(item.series ?? '');
    setMode('edit');
  };

  const trimmedName = name.trim();
  const trimmedSeries = series.trim();
  const unchanged = trimmedName === item.name && trimmedSeries === (item.series ?? '');

  const save = async (event) => {
    event.preventDefault();
    if (!trimmedName || unchanged) return;
    if (await run(() => onUpdate(item.id, { name: trimmedName, series: trimmedSeries }))) setMode('view');
  };

  const remove = async () => {
    if (await run(() => onDelete(item.id))) setMode('view');
  };

  const needed = Number(item.needed) > 0 ? Number(item.needed) : NEEDED_FALLBACK;
  const examples = Number(item.examples) || 0;
  const count = Number(item.count) || 0;

  if (mode === 'edit') {
    return (
      <li className={rowClass}>
        <form onSubmit={save} className="space-y-2" aria-label={t('animeCharacters.own.rename', { name: item.name })}>
          <div>
            <label htmlFor={`own-name-${item.id}`} className="block text-[11px] font-semibold text-neutral-500 dark:text-neutral-400 mb-1">{t('animeCharacters.own.nameLabel')}</label>
            <input
              id={`own-name-${item.id}`}
              ref={nameRef}
              type="text"
              value={name}
              maxLength={MAX_NAME_LENGTH}
              onChange={(event) => setName(event.target.value)}
              className={inputClass}
            />
          </div>
          <div>
            <label htmlFor={`own-series-${item.id}`} className="block text-[11px] font-semibold text-neutral-500 dark:text-neutral-400 mb-1">{t('animeCharacters.own.seriesLabel')}</label>
            <input
              id={`own-series-${item.id}`}
              type="text"
              value={series}
              maxLength={MAX_NAME_LENGTH}
              onChange={(event) => setSeries(event.target.value)}
              className={inputClass}
            />
          </div>
          {error && <p className={errorClass} role="alert">{error}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={isBusy || !trimmedName || unchanged} className={primaryButton}>{t('animeCharacters.save')}</button>
            <button type="button" onClick={close} disabled={isBusy} className={secondaryButton}>{t('common:cancel')}</button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li className={rowClass}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm font-semibold text-neutral-900 dark:text-white break-words">{item.name}</p>
          {item.series && <p className={subtleClass}>{item.series}</p>}
          <p className={subtleClass}>
            {examples < needed
              ? t('animeCharacters.own.needMore', { examples, needed, missing: needed - examples })
              : t('animeCharacters.own.pictures', { count, formatted: formatNumber(count) })}
          </p>
        </div>
        {!readOnly && mode === 'view' && (
          <div className="flex flex-shrink-0 items-center">
            <button
              type="button"
              onClick={startEdit}
              disabled={isBusy}
              className={iconButton}
              aria-label={t('animeCharacters.own.rename', { name: item.name })}
              title={t('animeCharacters.own.rename', { name: item.name })}
            >
              <Pencil className="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => { clearError(); setMode('delete'); }}
              disabled={isBusy}
              className={iconButton}
              aria-label={t('animeCharacters.own.delete', { name: item.name })}
              title={t('animeCharacters.own.delete', { name: item.name })}
            >
              <Trash2 className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
      {mode === 'delete' && (
        <div className="mt-2">
          <ConfirmBox
            danger
            busy={isBusy}
            message={t('animeCharacters.own.deleteConfirm', { name: item.name })}
            confirmLabel={t('animeCharacters.own.deleteYes')}
            onConfirm={remove}
            onCancel={close}
            testId="anime-own-delete-confirm"
          />
        </div>
      )}
      {mode === 'delete' && error && <p className={`${errorClass} mt-2`} role="alert">{error}</p>}
    </li>
  );
}

// "Your characters": what the user created, with its series and how many examples or pictures it has.
export function OwnCharactersList({ own, readOnly, isBusy, onUpdate, onDelete }) {
  const { t } = useTranslation('settings');
  return (
    <div className="space-y-2.5" data-testid="anime-own">
      <h5 className={subheadingClass}>{t('animeCharacters.own.title')}</h5>
      {own.length === 0 ? (
        <p className={subtleClass}>{readOnly ? t('animeCharacters.readOnlyEmpty') : t('animeCharacters.own.empty')}</p>
      ) : (
        <ul className="divide-y divide-gray-200/80 dark:divide-neutral-800">
          {own.map((item) => (
            <OwnRow key={item.id} item={item} readOnly={readOnly} isBusy={isBusy} onUpdate={onUpdate} onDelete={onDelete} />
          ))}
        </ul>
      )}
    </div>
  );
}

// The names of one listed character, edited as a short list: each name has an x, new ones are typed in. A name
// still in the field when Save is pressed counts too.
function NameEditor({ character, initial, isBusy, onSave, onCancel }) {
  const { t, i18n } = useTranslation('settings');
  const [draft, setDraft] = useState(initial);
  const [text, setText] = useState('');
  const { error, run } = useActionError();
  const inputRef = useRef(null);
  useEscapeKey(true, onCancel);
  useEffect(() => { inputRef.current?.focus(); }, []);

  const shown = characterName({ ...character, name: null }, i18n.language);
  const full = draft.length >= MAX_NAMES;

  // The draft with the typed text added, unless it is empty, a repeat or the list is full.
  const withTyped = () => {
    const typed = text.trim();
    if (!typed || full || draft.some((existing) => nameKey(existing) === nameKey(typed))) return draft;
    return [...draft, typed];
  };
  const commit = () => {
    setDraft(withTyped());
    setText('');
  };

  const finalNames = withTyped();
  const unchanged = finalNames.length === initial.length && finalNames.every((entry, index) => entry === initial[index]);

  const save = async () => {
    if (unchanged) return;
    if (await run(() => onSave(character.id, finalNames))) onCancel();
  };

  return (
    <div className="p-3 bg-white dark:bg-neutral-900 border border-indigo-200 dark:border-indigo-500/30 rounded-xl space-y-2.5" data-testid="anime-names-editor">
      <p className="text-xs font-bold text-neutral-800 dark:text-neutral-200 break-words">{t('animeCharacters.names.editorTitle', { name: shown })}</p>
      {draft.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {draft.map((entry) => (
            <li key={entry} className="inline-flex items-center gap-1 rounded-lg bg-indigo-50 dark:bg-indigo-500/10 border border-indigo-100 dark:border-indigo-500/20 pl-2.5 pr-1 text-xs font-semibold text-indigo-700 dark:text-indigo-300">
              <span className="break-all">{entry}</span>
              <button
                type="button"
                onClick={() => setDraft(draft.filter((other) => other !== entry))}
                disabled={isBusy}
                className="inline-flex h-7 w-7 max-sm:h-10 max-sm:w-10 items-center justify-center rounded-md hover:bg-indigo-100 dark:hover:bg-indigo-500/20 disabled:opacity-40"
                aria-label={t('animeCharacters.names.removeOne', { name: entry })}
                title={t('animeCharacters.names.removeOne', { name: entry })}
              >
                <X className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div>
        <label htmlFor={`names-input-${character.id}`} className="block text-[11px] font-semibold text-neutral-500 dark:text-neutral-400 mb-1">{t('animeCharacters.names.inputLabel')}</label>
        <div className="flex gap-2">
          <input
            id={`names-input-${character.id}`}
            ref={inputRef}
            type="text"
            value={text}
            maxLength={MAX_NAME_LENGTH}
            disabled={full}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              // Enter commits what the input method composed (Chinese, Japanese): not a name yet.
              if (event.key !== 'Enter' || isComposing(event)) return;
              event.preventDefault();
              commit();
            }}
            className={inputClass}
          />
          <button type="button" onClick={commit} disabled={isBusy || full || !text.trim()} className={secondaryButton}>{t('animeCharacters.names.addOne')}</button>
        </div>
        {full && <p className={`${subtleClass} mt-1`}>{t('animeCharacters.names.limit', { max: MAX_NAMES })}</p>}
      </div>
      {error && <p className={errorClass} role="alert">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={save} disabled={isBusy || unchanged} className={primaryButton}>{t('animeCharacters.save')}</button>
        <button type="button" onClick={onCancel} disabled={isBusy} className={secondaryButton}>{t('common:cancel')}</button>
      </div>
    </div>
  );
}

function NamesRow({ entry, readOnly, isBusy, onEdit, onRemove }) {
  const { t, i18n } = useTranslation('settings');
  const [confirming, setConfirming] = useState(false);
  const { error, run, clearError } = useActionError();
  const shown = characterName({ ...entry, name: null }, i18n.language);

  const remove = async () => {
    if (await run(() => onRemove(entry.id))) setConfirming(false);
  };

  return (
    <li className={rowClass}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm font-semibold text-neutral-900 dark:text-white break-words">{shown}</p>
          <p className={`${subtleClass} break-words`}>{entry.names.join(' · ')}</p>
        </div>
        {!readOnly && (
          <div className="flex flex-shrink-0 items-center">
            <button
              type="button"
              onClick={() => onEdit(entry)}
              disabled={isBusy}
              className={iconButton}
              aria-label={t('animeCharacters.names.edit', { name: shown })}
              title={t('animeCharacters.names.edit', { name: shown })}
            >
              <Pencil className="w-4 h-4" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => { clearError(); setConfirming(true); }}
              disabled={isBusy}
              className={iconButton}
              aria-label={t('animeCharacters.names.remove', { name: shown })}
              title={t('animeCharacters.names.remove', { name: shown })}
            >
              <Trash2 className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
      {confirming && (
        <div className="mt-2">
          <ConfirmBox
            danger
            busy={isBusy}
            message={t('animeCharacters.names.removeConfirm', { name: shown })}
            confirmLabel={t('animeCharacters.names.removeYes')}
            onConfirm={remove}
            onCancel={() => { clearError(); setConfirming(false); }}
            testId="anime-names-remove-confirm"
          />
        </div>
      )}
      {confirming && error && <p className={`${errorClass} mt-2`} role="alert">{error}</p>}
    </li>
  );
}

// "Your names for characters": the names the user gave to listed characters (`namesOf`: the character objects of
// the status with their `names`). "Add names" picks a character with CharacterPicker and opens its editor.
export function CharacterNamesList({ namesOf, names, ownIds, readOnly, isBusy, onSetNames }) {
  const { t } = useTranslation('settings');
  // The character being edited: { character, initial }, or null; and whether the picker is open.
  const [editing, setEditing] = useState(null);
  const [picking, setPicking] = useState(false);
  const entries = namesOf.filter((entry) => Array.isArray(entry.names) && entry.names.length > 0);

  const pick = (character) => {
    setPicking(false);
    const known = entries.find((entry) => entry.id === character.id)?.names ?? names?.[character.id] ?? [];
    setEditing({ character, initial: known });
  };

  return (
    <div className="space-y-2.5" data-testid="anime-names">
      <div className="flex items-center justify-between gap-2">
        <h5 className={subheadingClass}>{t('animeCharacters.names.title')}</h5>
        {!readOnly && !picking && !editing && (
          <button type="button" onClick={() => setPicking(true)} disabled={isBusy} className={secondaryButton}>
            <Plus className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
            {t('animeCharacters.names.add')}
          </button>
        )}
      </div>
      <p className={subtleClass}>{t('animeCharacters.names.intro')}</p>
      {picking && (
        <CharacterPicker
          onPick={pick}
          onCancel={() => setPicking(false)}
          excludeIds={ownIds}
          placeholder={t('animeCharacters.names.pickPlaceholder')}
          autoFocus
          disabled={isBusy}
        />
      )}
      {editing && (
        <NameEditor
          key={editing.character.id}
          character={editing.character}
          initial={editing.initial}
          isBusy={isBusy}
          onSave={onSetNames}
          onCancel={() => setEditing(null)}
        />
      )}
      {entries.length === 0 ? (
        !editing && !picking && <p className={subtleClass}>{readOnly ? t('animeCharacters.readOnlyEmpty') : t('animeCharacters.names.empty')}</p>
      ) : (
        <ul className="divide-y divide-gray-200/80 dark:divide-neutral-800">
          {entries.map((entry) => (
            <NamesRow
              key={entry.id}
              entry={entry}
              readOnly={readOnly}
              isBusy={isBusy}
              onEdit={(row) => { setPicking(false); setEditing({ character: row, initial: row.names }); }}
              onRemove={(id) => onSetNames(id, [])}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
