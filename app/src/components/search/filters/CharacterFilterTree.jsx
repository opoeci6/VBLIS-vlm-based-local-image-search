import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { API_BASE } from '../../../config';
import { formatNumber } from '../../../utils/formatters';
import { getMediaPreviewUrl } from '../../../utils/media';
import { MAX_CHARACTERS, characterName, isCharacterSelected, seriesName } from '../../../utils/characterNames';
import { FilterToggle } from './FilterToggle';

const formatCount = (value) => formatNumber(Number(value || 0));

// A "find in list" field is offered above this many characters.
export const FIND_FIELD_FROM = 12;
// How long the pointer rests on a character before its picture shows.
const PREVIEW_DELAY_MS = 350;
const PREVIEW_SIZE = 176;
const PREVIEW_GAP = 12;

// Compares names the way a person types them: width and case folded, no spaces.
const fold = (text) => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[\s_·・-]+/g, '');

// Every name the options give a character: the user's own, the English and the Chinese one.
const namesOf = (character) => [character.name, character.en, character.zh].filter(Boolean).map(fold);

const groupTitle = (group, t, language) => {
  if (group.kind === 'own') return t('character.yours');
  if (group.kind === 'other') return t('character.other');
  return seriesName(group, language) || t('character.other');
};

// Where the picture goes: beside the panel on the side with room, level with the row. Null when there is no room.
function previewPosition(row) {
  const panel = row.closest('[role="dialog"]')?.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  const left = panel?.left ?? box.left;
  const right = panel?.right ?? box.right;
  const room = PREVIEW_SIZE + PREVIEW_GAP;
  let x;
  if (window.innerWidth - right >= room) x = right + PREVIEW_GAP;
  else if (left >= room) x = left - room;
  else return null;
  const y = Math.min(Math.max(8, box.top + box.height / 2 - PREVIEW_SIZE / 2), Math.max(8, window.innerHeight - PREVIEW_SIZE - 8));
  return { x, y };
}

// The picture of a character, beside the panel while the pointer (or the keyboard focus) is on its row. Never over
// the panel, never in the way of the pointer, and nothing at all when the picture does not load.
const Preview = ({ preview, position }) => {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return createPortal(
    <img
      data-testid="character-preview"
      alt=""
      src={getMediaPreviewUrl(API_BASE, preview, 'thumbnail')}
      onError={() => setFailed(true)}
      style={{ left: position.x, top: position.y, width: PREVIEW_SIZE, height: PREVIEW_SIZE }}
      className="pointer-events-none fixed z-[61] border border-gray-200 bg-white object-cover object-top shadow-2xl dark:border-neutral-700 dark:bg-neutral-900"
    />,
    document.body
  );
};

const CharacterRow = ({ character, selected, disabled, onToggle, onShowPreview, onHidePreview }) => {
  const { i18n } = useTranslation('filters');
  const name = characterName(character, i18n.language) || character.id;
  return (
    <li>
      <FilterToggle
        pressed={selected}
        disabled={disabled}
        onClick={() => onToggle(character)}
        onPointerEnter={(event) => onShowPreview(event, character)}
        onPointerLeave={onHidePreview}
        onFocus={(event) => onShowPreview(event, character)}
        onBlur={onHidePreview}
        className={`w-full min-w-0 justify-between text-left ${disabled ? 'cursor-not-allowed opacity-50' : ''}`}
      >
        <span className="truncate">{name}</span>
        <span className="flex-shrink-0 font-normal">{formatCount(character.count)}</span>
      </FilterToggle>
    </li>
  );
};

const GroupNode = ({ group, expanded, onToggleExpanded, selected, full, onToggle, onShowPreview, onHidePreview, characters }) => {
  const { t, i18n } = useTranslation('filters');
  const title = groupTitle(group, t, i18n.language);
  return (
    <li>
      <button
        type="button"
        aria-label={expanded ? t('tree.collapse', { name: title }) : t('tree.expand', { name: title })}
        aria-expanded={expanded}
        onClick={() => onToggleExpanded(group.id)}
        className="flex min-h-10 w-full cursor-pointer items-center gap-1 rounded-lg py-0.5 pr-2 text-left text-xs font-semibold text-neutral-700 hover:bg-gray-100 dark:text-neutral-300 dark:hover:bg-neutral-800 sm:min-h-7"
      >
        {expanded ? <ChevronDown className="h-4 w-4 flex-shrink-0" /> : <ChevronRight className="h-4 w-4 flex-shrink-0" />}
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="flex-shrink-0 font-normal">{formatCount(group.count)}</span>
      </button>
      {expanded && (
        <ul className="ml-5 space-y-1 py-1">
          {characters.map(character => {
            const isSelected = isCharacterSelected(selected, character.id);
            return (
              <CharacterRow
                key={character.id}
                character={character}
                selected={isSelected}
                disabled={full && !isSelected}
                onToggle={onToggle}
                onShowPreview={onShowPreview}
                onHidePreview={onHidePreview}
              />
            );
          })}
        </ul>
      )}
    </li>
  );
};

// The characters of the filter options (groups: a series, "Your characters", "Other"; each with its characters) as
// an expandable list of filter toggles. `selected` holds toCharacterEntry entries; `onToggle` gets a character of
// the options. A group itself can't be selected.
export const CharacterFilterTree = ({ groups, selected, onToggle }) => {
  const { t } = useTranslation('filters');
  const [expanded, setExpanded] = useState(() => new Set());
  const [find, setFind] = useState('');
  const total = useMemo(() => groups.reduce((sum, group) => sum + (group.characters?.length ?? 0), 0), [groups]);
  const showFind = total > FIND_FIELD_FROM;
  const needle = showFind ? fold(find) : '';
  const full = selected.length >= MAX_CHARACTERS;

  const onToggleExpanded = useCallback((id) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // The picture. `preview` is { character, position } while one shows. A touch tap must not open it (it would stay
  // under the finger), nor a pen's: only a mouse does, and the keyboard focus.
  const [preview, setPreview] = useState(null);
  const timer = useRef(null);
  const lastPointer = useRef('mouse');
  const hidePreview = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = null;
    setPreview(null);
  }, []);
  const showPreview = useCallback((event, character) => {
    if (event.pointerType) {
      lastPointer.current = event.pointerType;
      if (event.pointerType !== 'mouse') return;
    } else if (lastPointer.current === 'touch' || lastPointer.current === 'pen') {
      return; // the focus a tap gives
    }
    if (!character.preview?.path) return;
    const row = event.currentTarget;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      const position = row.isConnected ? previewPosition(row) : null;
      setPreview(position ? { character, position } : null);
    }, PREVIEW_DELAY_MS);
  }, []);

  // Anything that moves the list, or leaves the panel, takes the picture away. It is a child of this component, so
  // closing the panel (Esc included) removes it with the rest.
  useEffect(() => {
    if (!preview) return undefined;
    window.addEventListener('scroll', hidePreview, true);
    window.addEventListener('resize', hidePreview);
    window.addEventListener('keydown', hidePreview, true);
    return () => {
      window.removeEventListener('scroll', hidePreview, true);
      window.removeEventListener('resize', hidePreview);
      window.removeEventListener('keydown', hidePreview, true);
    };
  }, [preview, hidePreview]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const visible = useMemo(() => groups
    .map(group => ({
      group,
      // A series that matches shows all its characters.
      characters: needle && !namesOf(group).some(name => name.includes(needle))
        ? (group.characters ?? []).filter(character => namesOf(character).some(name => name.includes(needle)))
        : (group.characters ?? []),
    }))
    .filter(entry => !needle || entry.characters.length > 0), [groups, needle]);

  return (
    <div>
      {showFind && (
        <input
          type="search"
          value={find}
          onChange={(event) => setFind(event.target.value)}
          aria-label={t('character.find')}
          placeholder={t('character.find')}
          className="mb-2 min-h-10 w-full rounded-xl border border-gray-200 bg-white px-3 py-1.5 text-base text-neutral-900 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-100 sm:min-h-0 sm:text-xs"
        />
      )}
      {full && <p className="mb-1 text-xs text-neutral-500 dark:text-neutral-400">{t('character.limit', { max: MAX_CHARACTERS })}</p>}
      {needle && visible.length === 0 ? (
        <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('character.noMatch')}</p>
      ) : (
        <ul className="max-h-52 overflow-y-auto custom-scrollbar">
          {visible.map(({ group, characters }) => (
            <GroupNode
              key={group.id}
              group={group}
              characters={characters}
              expanded={Boolean(needle) || expanded.has(group.id)}
              onToggleExpanded={onToggleExpanded}
              selected={selected}
              full={full}
              onToggle={onToggle}
              onShowPreview={showPreview}
              onHidePreview={hidePreview}
            />
          ))}
        </ul>
      )}
      {preview && <Preview key={preview.character.id} preview={preview.character.preview} position={preview.position} />}
    </div>
  );
};
