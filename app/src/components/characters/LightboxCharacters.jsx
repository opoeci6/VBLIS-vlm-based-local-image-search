import { useCallback, useRef, useState } from 'react';
import { Plus, UserRound, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { API_BASE } from '../../config';
import { useCharactersReady } from '../../session/charactersContext';
import { useReplica } from '../../session/replicaContext';
import { useSession } from '../../session/sessionContext';
import { apiFetch } from '../../utils/api';
import { characterName, characterOtherName } from '../../utils/characterNames';
import { cn } from '../../utils/cn';
import { isReadOnlyRefusal, readOnlyMessage } from '../../utils/replica';
import { CharacterPicker } from './CharacterPicker';

const NO_CHARACTERS = Object.freeze([]);
// What the backend wants before it looks for more pictures of a character of the user's own; the answer says so.
const FALLBACK_NEEDED = 5;

const busyKey = (path, id) => `${path}\u0000${id}`;

// POST JSON; { ok, data } with data = the answer's body (null when it has none). A network failure rejects.
const postJson = async (route, body) => {
  const res = await apiFetch(`${API_BASE}${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let data = null;
  try {
    data = await res.json();
  } catch { /* no body */ }
  return { ok: res.ok, data };
};

/**
 * The anime characters of the picture in the full-size view, with the owner's buttons to correct them. Renders
 * nothing while finding characters is off, for an item that is not an indexed result, and when there is nothing to
 * see for a viewer or in a photo of a place or a thing (`item.no_character`). `characters` is the list to show; `onChanged(path, list, maybe)` is called with the file's
 * new list (and its suggestions, when the answer had them) after every answer, for the path the request was made for (not the one on screen by then).
 */
export const LightboxCharacters = ({ item, characters, onChanged, onShowCharacter, setToast, uiTheme }) => {
  const { t, i18n } = useTranslation('media');
  const language = i18n.language;
  const ready = useCharactersReady();
  const { isOwner } = useSession();
  const { readOnly } = useReplica();
  const [adding, setAdding] = useState(false);
  // Requests of the picture on screen and of the ones left behind: keys of the characters being changed.
  const [busy, setBusy] = useState(() => new Set());
  // Per file the end of its chain of requests: one at a time, so answers arrive in the order of the requests and
  // the last one holds everything the earlier ones did.
  const chainsRef = useRef(new Map());
  // The suggestions ("maybe also") of a file as its last answer gave them, by path; until one arrives the item's own.
  const [maybeByPath, setMaybeByPath] = useState(() => new Map());

  const path = item?.path;
  const recordId = item?.id;
  // The picker belongs to one file: moving to another picture closes it (the frames of one video share a path).
  const [pickerPath, setPickerPath] = useState(path);
  if (pickerPath !== path) {
    setPickerPath(path);
    setAdding(false);
  }

  const toastError = useCallback((data) => {
    let message;
    if (isReadOnlyRefusal(data)) message = readOnlyMessage();
    else if (data?.code === 'duplicate_name') message = t('characters.errorDuplicateName');
    else if (data?.code === 'not_ready') message = t('characters.errorNotReady');
    else if (data?.code === 'unavailable') message = t('characters.errorUnavailable');
    else message = t('characters.errorGeneric');
    setToast({ message, type: 'error' });
  }, [setToast, t]);

  // The toast for an answer that touched one of the user's own characters, or null when it has nothing to add.
  const ownToast = useCallback((own, name) => {
    if (!own || !Number.isFinite(own.examples)) return null;
    const needed = Number.isFinite(own.needed) ? own.needed : FALLBACK_NEEDED;
    if (own.examples < needed) {
      return {
        message: t('characters.examples', { current: own.examples, needed, missing: needed - own.examples }),
        type: 'info',
      };
    }
    if (own.examples === needed) return { message: t('characters.looksForMore', { name }), type: 'success' };
    return null;
  }, [t]);

  // Runs `request` after the earlier ones for the same file; `done(data)` makes the toast of a successful one.
  const submit = (targetPath, keys, request, done) => {
    setBusy(previous => new Set([...previous, ...keys]));
    const run = (chainsRef.current.get(targetPath) ?? Promise.resolve()).then(async () => {
      try {
        const { ok, data } = await request();
        if (!ok) {
          toastError(data);
          return;
        }
        if (Array.isArray(data?.characters)) {
          onChanged(targetPath, data.characters, Array.isArray(data.maybe) ? data.maybe : undefined);
        }
        if (Array.isArray(data?.maybe)) setMaybeByPath(previous => new Map(previous).set(targetPath, data.maybe));
        const toast = done(data);
        if (toast) setToast(toast);
      } catch {
        toastError(null);
      } finally {
        setBusy((previous) => {
          const next = new Set(previous);
          keys.forEach(key => next.delete(key));
          return next;
        });
      }
    });
    chainsRef.current.set(targetPath, run);
    run.then(() => {
      if (chainsRef.current.get(targetPath) === run) chainsRef.current.delete(targetPath);
    });
  };

  if (!ready || !item || item.isBrowsing || recordId === undefined || recordId === null) return null;
  const list = Array.isArray(characters) ? characters : NO_CHARACTERS;
  const canEdit = isOwner && !readOnly;
  if (list.length === 0 && (!canEdit || item.no_character === true)) return null;

  const base = { record_id: recordId, path };
  const pendingIds = [...busy]
    .filter(key => key.startsWith(`${path}\u0000`))
    .map(key => key.slice(path.length + 1));
  // Suggestions only for the owner, and never one that is on the picture already or being added right now.
  const proposed = maybeByPath.get(path) ?? item.maybe;
  const maybe = !canEdit || !Array.isArray(proposed) ? NO_CHARACTERS : proposed.filter(
    suggestion => !list.some(character => character.id === suggestion.id) && !pendingIds.includes(suggestion.id)
  );

  const pick = (character) => {
    setAdding(false);
    const name = characterName(character, language);
    submit(
      path,
      [busyKey(path, character.id)],
      () => postJson('/characters/fix', { ...base, character_id: character.id, verdict: 1 }),
      (data) => ownToast(data?.own, name) ?? { message: t('characters.added', { name }), type: 'success' }
    );
  };

  // "Not this one" for a suggestion: verdict -1. When that was the last suggestion the picture is settled for the
  // "May show more characters" page too (dismissed there); Undo brings both back, in the same chain of requests.
  const reject = (suggestion) => {
    const name = characterName(suggestion, language);
    const keys = [busyKey(path, suggestion.id)];
    const fix = (verdict) => postJson('/characters/fix', { ...base, character_id: suggestion.id, verdict });
    let settled = false;
    let dismissFailed = false;
    const undo = () => submit(
      path,
      keys,
      async () => {
        if (settled) {
          const restored = await postJson('/characters/more/restore', { paths: [path] });
          if (!restored.ok) return restored;
        }
        return fix(0);
      },
      () => null
    );
    submit(
      path,
      keys,
      async () => {
        const marked = await fix(-1);
        if (!marked.ok || !Array.isArray(marked.data?.maybe) || marked.data.maybe.length > 0) return marked;
        // A failure here keeps the -1: it only shows the error.
        try {
          const dismissed = await postJson('/characters/more/dismiss', { paths: [path] });
          settled = dismissed.ok;
          if (!dismissed.ok) toastError(dismissed.data);
          dismissFailed = !dismissed.ok;
        } catch {
          toastError(null);
          dismissFailed = true;
        }
        return marked;
      },
      () => (dismissFailed ? null : {
        message: t('characters.markedNotThis', { name }),
        type: 'success',
        action: { label: t('characters.undo'), onClick: undo },
      })
    );
  };

  const create = (name) => {
    setAdding(false);
    submit(
      path,
      [busyKey(path, `create:${name}`)],
      () => postJson('/characters/own', { name, ...base }),
      (data) => {
        const shown = data?.character ? characterName(data.character, language) || name : name;
        return ownToast(data?.own, shown) ?? { message: t('characters.added', { name: shown }), type: 'success' };
      }
    );
  };

  const remove = (character) => {
    const name = characterName(character, language);
    submit(
      path,
      [busyKey(path, character.id)],
      async () => {
        // One the user added is forgotten (0); one VBLIS recognised is marked as wrong (-1). One that is both is
        // still there after the first step, so it takes the second as well.
        const fix = (verdict) => postJson('/characters/fix', { ...base, character_id: character.id, verdict });
        if (character.source !== 'you') return fix(-1);
        const forgotten = await fix(0);
        const stillThere = forgotten.ok && Array.isArray(forgotten.data?.characters)
          && forgotten.data.characters.some(entry => entry.id === character.id);
        return stillThere ? fix(-1) : forgotten;
      },
      () => ({ message: t('characters.removed', { name }), type: 'success' })
    );
  };

  const modern = uiTheme === 'modern';
  const chip = cn(
    'inline-flex min-h-10 items-center gap-1.5 border px-3 text-sm sm:min-h-8',
    modern
      ? 'rounded-full border-white/20 bg-white/10 text-neutral-100'
      : 'rounded-none border-white bg-black font-mono text-white'
  );
  const hoverable = modern ? 'hover:bg-white/20' : 'hover:underline';

  return (
    <div
      role="group"
      aria-label={t('characters.groupLabel')}
      className="mb-2 flex flex-wrap items-center justify-center gap-1.5 px-4"
    >
      {list.map((character) => {
        const name = characterName(character, language);
        const other = characterOtherName(character, language);
        const isBusy = busy.has(busyKey(path, character.id));
        const title = [other, character.source === 'you' ? t('characters.addedByYou') : '']
          .filter(Boolean).join(' · ');
        const label = (
          <>
            <UserRound className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words text-left">{name}</span>
          </>
        );
        return (
          <span key={character.id} className={cn(chip, 'p-0', isBusy && 'opacity-60')}>
            {onShowCharacter ? (
              <button
                type="button"
                disabled={isBusy}
                title={title || undefined}
                onClick={() => onShowCharacter(character)}
                className={cn(
                  'inline-flex min-h-10 items-center gap-1.5 py-0 pl-3 sm:min-h-8',
                  canEdit ? 'pr-1' : 'pr-3',
                  modern && 'rounded-l-full',
                  !canEdit && modern && 'rounded-r-full',
                  hoverable
                )}
              >
                {label}
              </button>
            ) : (
              <span title={title || undefined} className={cn('inline-flex items-center gap-1.5 pl-3', canEdit ? 'pr-1' : 'pr-3')}>
                {label}
              </span>
            )}
            {canEdit && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => remove(character)}
                aria-label={t('characters.notThis', { name })}
                title={t('characters.notThis', { name })}
                className={cn(
                  'flex min-h-10 min-w-10 items-center justify-center sm:min-h-8 sm:min-w-8',
                  modern && 'rounded-r-full',
                  hoverable
                )}
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </span>
        );
      })}
      {canEdit && !adding && (
        <button
          type="button"
          onClick={() => setAdding(true)}
          className={cn(chip, 'border-dashed', hoverable)}
        >
          <Plus className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
          {t('characters.add')}
        </button>
      )}
      {maybe.length > 0 && (
        <div className="flex basis-full flex-wrap items-center justify-center gap-1.5">
          <span className={cn('text-sm', modern ? 'text-neutral-300' : 'font-mono text-neutral-300')}>
            {t('characters.maybeAlso')}
          </span>
          {maybe.map((suggestion) => {
            const name = characterName(suggestion, language);
            const other = characterOtherName(suggestion, language);
            const isBusy = busy.has(busyKey(path, suggestion.id));
            const dashed = cn(
              'inline-flex min-h-10 items-center gap-1.5 border border-dashed text-sm sm:min-h-8',
              modern
                ? 'border-white/30 bg-transparent text-neutral-300'
                : 'border-neutral-400 bg-black font-mono text-neutral-300',
              hoverable
            );
            return (
              <span key={suggestion.id} className="inline-flex items-center">
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => pick(suggestion)}
                  aria-label={t('characters.maybeAdd', { name })}
                  title={other || undefined}
                  className={cn(dashed, 'border-r-0 pl-3 pr-1', modern ? 'rounded-l-full rounded-r-none' : 'rounded-none')}
                >
                  <Plus className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
                  <span className="min-w-0 break-words text-left">{name}</span>
                </button>
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => reject(suggestion)}
                  aria-label={t('characters.notThis', { name })}
                  title={t('characters.notThis', { name })}
                  className={cn(dashed, 'min-w-10 justify-center border-l-0 px-0 sm:min-w-8', modern ? 'rounded-l-none rounded-r-full' : 'rounded-none')}
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </span>
            );
          })}
        </div>
      )}
      {canEdit && adding && (
        // A row of its own; the list opens over the picture, because below it the window ends
        <div className="flex basis-full justify-center">
          {/* A width of its own: the caption around it is only as wide as its text */}
          <div className="flex w-[min(26rem,calc(100vw-2rem))] items-start gap-1.5">
            <CharacterPicker
              tone="dark"
              listAbove
              autoFocus
              excludeIds={[...list.map(character => character.id), ...pendingIds]}
              onPick={pick}
              onCreate={create}
              onCancel={() => setAdding(false)}
            />
            <button
              type="button"
              onClick={() => setAdding(false)}
              aria-label={t('common:cancel')}
              title={t('common:cancel')}
              className={cn(chip, 'min-w-10 flex-shrink-0 justify-center px-0 sm:min-w-8', hoverable)}
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
