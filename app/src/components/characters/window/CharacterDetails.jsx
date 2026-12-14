import { useId, useState } from 'react';
import { ArrowLeft, LayoutGrid, Pencil, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SuggestInput } from '../../common/SuggestInput';
import { useBackToClose } from '../../../hooks/useBackToClose';
import { useEscapeKey } from '../../../hooks/useEscapeKey';
import {
  MAX_NAME_LENGTH, addName, editableSeries, nameOf, otherNames, sameList, seriesLabel,
} from '../../../utils/characterList';
import { cn } from '../../../utils/cn';
import { formatNumber } from '../../../utils/formatters';
import { NamesField } from './NamesField';
import { PictureBelt } from './PictureBelt';
import { changeOwn, deleteOwn, setNames } from './characterRequests';
import { dangerButton, errorText, iconButton, inputClass, mutedText, plainButton, primaryButton } from './windowStyles';
import { useFailureText, usePhrases } from './windowText';

const NONE = Object.freeze([]);

const Field = ({ id, label, hint, children }) => (
  <div>
    <label htmlFor={id} className="mb-1 block text-xs font-semibold text-neutral-700 dark:text-neutral-300">{label}</label>
    {children}
    {hint && <p className={cn('mt-1 text-xs', mutedText)}>{hint}</p>}
  </div>
);

/**
 * The panel over the right part for one character: a belt of its pictures (PictureBelt), names and pictures, a button
 * to add it to the search and one for all its pictures (`onShowAll()`), and, for whoever may edit, an Edit mode (name
 * and series of the user's own character, the user's names for any character) with Delete for an own one. Only what
 * changed is sent. `onChanged()` runs after a request went through, so the list is loaded again. Esc leaves the edit
 * mode first, then the panel. `onOpenPicture` and `startPicture` are for the belt.
 */
export function CharacterDetails({
  character, seriesById, seriesSuggestions, selected, full, canEdit, onToggle, onClose, onChanged,
  refresh, onOpenPicture, onShowAll, startPicture,
}) {
  const { t, i18n } = useTranslation('characters');
  const language = i18n.language;
  const failureText = useFailureText();
  const phrases = usePhrases();
  const idBase = useId();
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState('');
  const [series, setSeries] = useState('');
  const [mine, setMine] = useState(NONE);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const shown = nameOf(character, language);
  const currentSeries = editableSeries(character, seriesById, language);
  const currentMine = character.mine ?? NONE;

  const stopEditing = () => {
    setEditing(false);
    setConfirming(false);
    setError('');
  };
  useBackToClose(true, onClose);
  useEscapeKey(true, onClose);
  useEscapeKey(editing, () => (confirming ? setConfirming(false) : stopEditing()));

  const startEditing = () => {
    setName(character.name ?? '');
    setSeries(currentSeries);
    setMine(currentMine);
    setTyped('');
    setError('');
    setConfirming(false);
    setEditing(true);
  };

  // What the form changes. A name still typed in the field counts.
  const trimmedName = name.trim();
  const trimmedSeries = series.trim();
  const finalNames = addName(mine, typed);
  const changes = {};
  if (character.own) {
    if (trimmedName && trimmedName !== character.name) changes.name = trimmedName;
    if (trimmedSeries !== currentSeries) changes.series = trimmedSeries;
  }
  const namesChanged = !sameList(finalNames, currentMine);
  const canSave = !busy && (Object.keys(changes).length > 0 || namesChanged) && (!character.own || Boolean(trimmedName));

  const save = async (event) => {
    event.preventDefault();
    if (!canSave) return;
    setBusy(true);
    setError('');
    let changed = false;
    let failure = null;
    if (Object.keys(changes).length > 0) {
      const result = await changeOwn(character.id, changes);
      if (result.ok) changed = true;
      else failure = result;
    }
    if (!failure && namesChanged) {
      const result = await setNames(character.id, finalNames);
      if (result.ok) changed = true;
      else failure = result;
    }
    setBusy(false);
    if (changed) onChanged();
    if (failure) setError(failureText(failure));
    else stopEditing();
  };

  const remove = async () => {
    setBusy(true);
    setError('');
    const result = await deleteOwn(character.id);
    setBusy(false);
    if (!result.ok) {
      setConfirming(false);
      setError(failureText(result));
      return;
    }
    onChanged();
    onClose();
  };

  const others = otherNames(character, language);
  const seriesText = seriesLabel(character, seriesById, language);
  const examples = Number(character.examples);
  const needed = Number(character.needed) > 0 ? Number(character.needed) : 5;

  return (
    <aside
      aria-label={t('card.detailsOf', { name: shown })}
      className="absolute inset-0 z-20 flex flex-col border-l border-gray-200 bg-white shadow-2xl dark:border-neutral-800 dark:bg-neutral-900 sm:left-auto sm:w-[340px]"
    >
      <div className="flex min-h-14 flex-shrink-0 items-center gap-2 border-b border-gray-100 py-2 pl-3 pr-14 dark:border-neutral-800">
        <button type="button" onClick={onClose} aria-label={t('details.back')} title={t('details.back')} className={iconButton}>
          <ArrowLeft className="h-5 w-5" aria-hidden="true" />
        </button>
        {/* A long name wraps: this is where all of it can be read */}
        <h3 className="min-w-0 flex-1 break-words font-bold leading-snug text-neutral-900 dark:text-white">{shown}</h3>
        {canEdit && !editing && (
          <button type="button" onClick={startEditing} className={cn(plainButton, 'px-3')}>
            <Pencil className="h-4 w-4" aria-hidden="true" />
            {t('details.edit')}
          </button>
        )}
      </div>

      <form onSubmit={save} className="custom-scrollbar min-h-0 flex-1 space-y-5 overflow-y-auto p-4">
        <PictureBelt
          character={character}
          canEdit={canEdit}
          onChanged={onChanged}
          refresh={refresh}
          onOpenPicture={onOpenPicture}
          onShowAll={onShowAll}
          startPicture={startPicture}
        />
        <p className={cn('break-words text-sm', mutedText)}>
          {t('count.pictures', { count: character.count, formatted: formatNumber(character.count) })}
          {seriesText && ` · ${seriesText}`}
        </p>
        {!editing && (
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => onToggle(character)}
              disabled={!selected && full}
              className={cn(selected ? plainButton : primaryButton, 'w-full')}
            >
              {selected ? t('details.removeFromSearch') : t('details.addToSearch')}
            </button>
            {character.count >= 2 && (
              <button type="button" onClick={onShowAll} className={cn(plainButton, 'w-full')}>
                <LayoutGrid className="h-4 w-4" aria-hidden="true" />
                {t('pictures.all', { pictures: phrases.pictures(character.count) })}
              </button>
            )}
          </div>
        )}

        {editing && character.own && (
          <>
            <Field id={`${idBase}-name`} label={t('details.nameLabel')}>
              <input
                id={`${idBase}-name`}
                type="text"
                value={name}
                maxLength={MAX_NAME_LENGTH}
                disabled={busy}
                autoFocus
                onChange={(event) => setName(event.target.value)}
                className={inputClass}
              />
            </Field>
            <Field id={`${idBase}-series`} label={t('details.seriesLabel')} hint={t('details.seriesHint')}>
              <SuggestInput
                id={`${idBase}-series`}
                value={series}
                onChange={setSeries}
                suggestions={seriesSuggestions}
                newLabel={(text) => t('details.newSeries', { name: text })}
                placeholder={t('details.seriesPlaceholder')}
                maxLength={MAX_NAME_LENGTH}
                disabled={busy}
              />
            </Field>
          </>
        )}

        {!character.own && (
          <div>
            <p className="mb-1 text-xs font-semibold text-neutral-700 dark:text-neutral-300">{t('details.otherNames')}</p>
            <p className={cn('text-sm', mutedText)}>{others.length > 0 ? others.join(', ') : t('details.noOtherNames')}</p>
          </div>
        )}

        {editing ? (
          <Field id={`${idBase}-names`} label={t('details.yourNames')} hint={t('details.yourNamesHint')}>
            <NamesField
              id={`${idBase}-names`}
              names={mine}
              onNames={setMine}
              typed={typed}
              onTyped={setTyped}
              disabled={busy}
              autoFocus={!character.own}
            />
          </Field>
        ) : (
          <div>
            <p className="mb-1 text-xs font-semibold text-neutral-700 dark:text-neutral-300">{t('details.yourNames')}</p>
            <p className={cn('break-words text-sm', mutedText)}>{currentMine.length > 0 ? currentMine.join(', ') : t('details.noYourNames')}</p>
          </div>
        )}

        {character.own && Number.isFinite(examples) && (
          <p className={cn('text-xs', mutedText)}>
            {examples < needed
              ? t('details.needMore', { current: examples, needed, missing: needed - examples })
              : t('details.taught', { count: examples, formatted: formatNumber(examples) })}
          </p>
        )}

        {error && <p role="alert" className={errorText}>{error}</p>}

        {editing && (
          <div className="flex gap-2">
            <button type="submit" disabled={!canSave} className={cn(primaryButton, 'flex-1')}>{t('details.save')}</button>
            <button type="button" onClick={stopEditing} disabled={busy} className={plainButton}>{t('common:cancel')}</button>
          </div>
        )}

        {editing && character.own && (
          <div className="border-t border-gray-100 pt-4 dark:border-neutral-800">
            {confirming ? (
              <div className="space-y-2">
                <p className="text-sm text-neutral-800 dark:text-neutral-200">{t('details.deleteConfirm', { name: shown })}</p>
                <div className="flex gap-2">
                  <button type="button" onClick={remove} disabled={busy} className={cn(dangerButton, 'flex-1')}>{t('details.deleteYes')}</button>
                  <button type="button" onClick={() => setConfirming(false)} disabled={busy} className={cn(plainButton, 'flex-1')}>{t('common:cancel')}</button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirming(true)}
                disabled={busy}
                className="inline-flex min-h-10 items-center gap-2 text-sm font-semibold text-rose-600 hover:underline disabled:opacity-40 dark:text-rose-400"
              >
                <Trash2 className="h-4 w-4" aria-hidden="true" />
                {t('details.delete')}
              </button>
            )}
          </div>
        )}
      </form>
    </aside>
  );
}
