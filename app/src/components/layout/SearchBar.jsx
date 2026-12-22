import { useRef } from 'react';
import { Search, Loader2, X, ImagePlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SearchFiltersButton } from '../search/filters/SearchFiltersButton';
import { cn } from '../../utils/cn';
import { useSession } from '../../session/sessionContext';
import { useCharactersReady } from '../../session/charactersContext';
import { CharacterChips, CharacterNotice } from '../search/CharacterChips';
import { PeopleChips } from '../search/PeopleChips';
import { CharacterSuggestionList } from '../search/CharacterSuggestionList';
import { useCharacterBox } from '../search/useCharacterBox';

// A button of the row under the search box: at least 44 px tall and sharing the width on a phone, its own size from sm up.
const PHONE_ROW_BUTTON = 'min-h-[44px] flex-1 justify-center px-3 sm:min-h-0 sm:flex-none sm:px-4';

const NO_CHARACTERS = [];
const NO_PEOPLE = [];

// The search box with its buttons. Finding anime characters (when the backend says it is ready) adds to it: the
// suggestions under the box, the chips of the picked characters and the line that follows Enter on an exact name.
// `characters`: the chips (toCharacterEntry entries); `onPickCharacter(character)`: a suggestion was chosen;
// `onExactCharacter(character, text)`: Enter on a text that is exactly one name; `onRemoveCharacter(id)`;
// `characterNotice`: { character, text } while the line after an exact name is shown; `onSearchAsWords`.
// `people`: the people of the search ([{ id, name }]), chips too; `onRemovePerson(id)`.
export const SearchBar = ({
  handleSearch, isSearching, searchInputRef, query, setQuery, activeFilterCount = 0, filtersOpen = false, onToggleFilters,
  hasSearchResults = false, onClearSearch, onPickImage,
  characters = NO_CHARACTERS, onPickCharacter, onExactCharacter, onRemoveCharacter, characterNotice = null, onSearchAsWords,
  people = NO_PEOPLE, onRemovePerson
}) => {
  const { t } = useTranslation('search');
  const { mode, may } = useSession();
  const charactersReady = useCharactersReady();
  const chips = charactersReady ? characters : NO_CHARACTERS;
  const box = useCharacterBox({
    ready: charactersReady,
    query,
    characters: chips,
    onPick: onPickCharacter,
    onExact: onExactCharacter,
    onRemoveCharacter,
    onSubmitText: handleSearch
  });
  const pictureInputRef = useRef(null);
  const showNotice = charactersReady && Boolean(characterNotice);
  // Whether the x has more to clear than the text: results, or the chips.
  const clearsSearch = hasSearchResults || chips.length > 0 || people.length > 0;
  // Chips stand under the box and the buttons beside it
  const stacked = charactersReady || people.length > 0;
  // A browser has no drag and drop of paths to rely on, so it gets a button. The desktop app keeps its drop.
  const canPickImage = mode === 'network' && may('image_search') && Boolean(onPickImage);
  return (
  <form
    onSubmit={charactersReady ? box.onSubmit : handleSearch}
    // With characters or people the form is a grid: the box, the chips and the notice stack up, and the buttons stand
    // beside the box.
    className={cn('flex-1 max-w-2xl w-full relative group gap-2', stacked ? 'grid sm:grid-cols-[minmax(0,1fr)_auto]' : 'flex flex-col sm:flex-row')}
  >
    <div className={cn('relative', stacked ? 'min-w-0' : 'sm:flex-1')}>
      <div className="absolute inset-y-0 left-4 flex items-center pointer-events-none">
        {isSearching ? <Loader2 className="w-5 h-5 text-neutral-400 dark:text-neutral-500 animate-spin" /> : <Search className="w-5 h-5 text-neutral-400 dark:text-neutral-500 group-focus-within:text-indigo-600 dark:group-focus-within:text-indigo-400 transition-colors" />}
      </div>
      <input
        ref={searchInputRef}
        type="text"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          box.typed();
        }}
        {...box.inputProps}
        placeholder={t('searchBar.placeholder')}
        className="w-full bg-white dark:bg-neutral-900/50 border border-gray-200 dark:border-neutral-800 rounded-2xl py-3 sm:py-4 pl-12 pr-12 text-base outline-none transition-all duration-300 focus:bg-white dark:focus:bg-neutral-900 focus:border-indigo-400 dark:focus:border-indigo-500/50 focus:ring-4 focus:ring-indigo-500/10 placeholder:text-neutral-400 dark:placeholder:text-neutral-600 shadow-xl shadow-black/5 dark:shadow-black/20 text-neutral-900 dark:text-white"
      />
      {charactersReady && box.open && (
        <CharacterSuggestionList id={box.listId} rows={box.rows} activeIndex={box.activeIndex} onPick={box.pick} />
      )}
      {(query.length > 0 || clearsSearch) && (
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            // With a search behind the box (results, or none found) or chips, the app decides what else goes besides the text
            if (clearsSearch && onClearSearch) onClearSearch();
            else setQuery('');
            searchInputRef.current?.focus();
          }}
          className="absolute inset-y-0 right-3 flex items-center justify-center px-2"
          aria-label={t('searchBar.clear')}
          title={t('searchBar.clear')}
        >
          <X className="w-4 h-4" />
        </button>
      )}
    </div>
    {chips.length > 0 && <CharacterChips characters={chips} onRemove={onRemoveCharacter} className="sm:col-start-1 sm:row-start-2" />}
    {people.length > 0 && <PeopleChips people={people} onRemove={onRemovePerson} className="sm:col-start-1" />}
    {showNotice && <CharacterNotice character={characterNotice.character} text={characterNotice.text} onSearchAsWords={onSearchAsWords} className="sm:col-start-1" />}
    {/* On a phone the buttons sit in a row of their own under the box and share its width. From sm up the row
        disappears (display: contents) and they stand next to the box as before. With characters it is a flex row of
        its own, beside the box. */}
    <div className={cn('flex gap-2', stacked ? 'sm:col-start-2 sm:row-start-1' : 'sm:contents')}>
      <SearchFiltersButton activeCount={activeFilterCount} isOpen={filtersOpen} onToggle={onToggleFilters} className={PHONE_ROW_BUTTON} />
      {canPickImage && (
        <>
          <input
            ref={pictureInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            data-testid="picture-input"
            onChange={(event) => {
              const file = event.target.files?.[0];
              // Reset so that choosing the same file again fires change again.
              event.target.value = '';
              if (file) onPickImage(file);
            }}
          />
          <button
            type="button"
            onClick={() => pictureInputRef.current?.click()}
            title={t('searchBar.pickImage')}
            aria-label={t('searchBar.pickImage')}
            className={cn(
              'inline-flex items-center gap-1.5 px-4 py-3 border rounded-2xl transition-all active:scale-95 shadow-sm cursor-pointer whitespace-nowrap text-sm font-medium bg-white dark:bg-neutral-900/50 border-gray-200 dark:border-neutral-800 text-neutral-700 dark:text-neutral-300 hover:bg-gray-50 dark:hover:bg-neutral-800',
              PHONE_ROW_BUTTON
            )}
          >
            <ImagePlus className="w-4 h-4" aria-hidden="true" />
            <span className="sm:hidden">{t('filters:button.pictureText')}</span>
          </button>
        </>
      )}
      <button
        type="submit"
        className={cn(
          'px-5 py-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-2xl transition-all hover:scale-105 active:scale-95 font-medium text-sm shadow-lg shadow-indigo-500/20',
          PHONE_ROW_BUTTON,
          'sm:px-5'
        )}
      >
        {t('searchBar.submit')}
      </button>
    </div>
  </form>
  );
};
