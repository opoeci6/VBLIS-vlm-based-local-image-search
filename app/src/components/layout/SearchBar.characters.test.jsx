import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CharactersReadyContext } from '../../session/charactersContext';
import { resetEscapeKeyForTests } from '../../hooks/useEscapeKey';
import { SearchBar } from './SearchBar';

const series = [{ id: 'blue_archive', en: 'Blue Archive', zh: '蔚蓝档案' }];
const midori = { id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false, series, count: 23, exact: false };
const momoi = { id: 'd:2', en: 'Momoi', zh: '才羽桃井', name: null, own: false, series, count: 1203, exact: false };
const entry = (character) => ({ id: character.id, en: character.en, zh: character.zh, name: character.name, own: character.own });

const answer = (suggestions) => ({ ok: true, json: async () => ({ suggestions }) });

describe('SearchBar with anime characters', () => {
  let suggest;
  let fetchMock;
  let handlers;

  // The SearchBar is controlled, so a small owner holds its text like App does.
  const Harness = ({ ready = true, initialQuery = '', characters = [], characterNotice = null, hasSearchResults = false }) => {
    const [query, setQuery] = useState(initialQuery);
    return (
      <CharactersReadyContext.Provider value={ready}>
        <SearchBar
          handleSearch={handlers.handleSearch}
          isSearching={false}
          searchInputRef={{ current: null }}
          query={query}
          setQuery={setQuery}
          hasSearchResults={hasSearchResults}
          onClearSearch={handlers.onClearSearch}
          characters={characters}
          onPickCharacter={handlers.onPickCharacter}
          onExactCharacter={handlers.onExactCharacter}
          onRemoveCharacter={handlers.onRemoveCharacter}
          characterNotice={characterNotice}
          onSearchAsWords={handlers.onSearchAsWords}
        />
      </CharactersReadyContext.Provider>
    );
  };

  const input = () => screen.getByPlaceholderText(/Search images/);
  const type = (text) => fireEvent.change(input(), { target: { value: text } });
  const key = (name, init = {}) => fireEvent.keyDown(input(), { key: name, ...init });
  const options = () => screen.queryAllByRole('option');
  const suggestCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/characters/suggest'));
  // Types and waits for the list (the suggestions come after a short pause in typing).
  const typeAndWait = async (text) => {
    fireEvent.focus(input());
    type(text);
    await screen.findByRole('listbox');
  };

  beforeEach(() => {
    resetEscapeKeyForTests();
    handlers = {
      handleSearch: vi.fn((event) => event.preventDefault()),
      onClearSearch: vi.fn(),
      onPickCharacter: vi.fn(),
      onExactCharacter: vi.fn(),
      onRemoveCharacter: vi.fn(),
      onSearchAsWords: vi.fn(),
    };
    suggest = vi.fn(() => [midori, momoi]);
    fetchMock = vi.fn(async (url) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === '/characters/suggest') return answer(await suggest(parsed.searchParams.get('q')));
      return { ok: true, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    resetEscapeKeyForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('while finding characters is not ready', () => {
    it('asks for nothing, shows nothing and searches at once', async () => {
      const { container } = render(<Harness ready={false} />);
      type('midori');
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(fetchMock).not.toHaveBeenCalled();
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(screen.queryByRole('combobox')).toBeNull();
      expect(input().getAttribute('aria-expanded')).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      expect(handlers.handleSearch).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
      // The layout is the one it always was.
      expect(container.querySelector('form').className).toContain('sm:flex-row');
    });

    it('hides chips it was given, and Backspace does not remove them', () => {
      render(<Harness ready={false} characters={[entry(midori)]} />);
      expect(screen.queryByTestId('character-chip')).toBeNull();
      key('Backspace');
      expect(handlers.onRemoveCharacter).not.toHaveBeenCalled();
    });
  });

  describe('suggestions', () => {
    it('lists them as the options of a combobox, in the interface language', async () => {
      render(<Harness />);
      const box = input();
      expect(box.getAttribute('role')).toBe('combobox');
      expect(box.getAttribute('aria-expanded')).toBe('false');

      await typeAndWait('mi');
      const list = screen.getByRole('listbox');
      expect(box.getAttribute('aria-expanded')).toBe('true');
      expect(box.getAttribute('aria-controls')).toBe(list.id);
      const rows = options().map(row => row.textContent);
      expect(rows).toEqual([
        'Midori (才羽绿)· Blue Archive · 23 pictures',
        'Momoi (才羽桃井)· Blue Archive · 1,203 pictures',
      ]);
      expect(suggestCalls()).toHaveLength(1);
    });

    it('shows six rows at most, and none for a failed or empty answer', async () => {
      suggest.mockReturnValue(Array.from({ length: 8 }, (_, n) => ({ ...midori, id: `d:${n + 10}`, en: `C${n}` })));
      render(<Harness />);
      await typeAndWait('c');
      expect(options()).toHaveLength(6);

      suggest.mockReturnValue([]);
      type('zzz');
      await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());

      fetchMock.mockRejectedValue(new Error('offline'));
      type('yyy');
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(screen.queryByRole('listbox')).toBeNull();
    });

    it('does not offer a character that is a chip already', async () => {
      render(<Harness characters={[entry(midori)]} />);
      await typeAndWait('mi');
      expect(options().map(row => row.textContent)).toEqual(['Momoi (才羽桃井)· Blue Archive · 1,203 pictures']);
    });

    it('moves with the arrows, wrapping, and nothing is highlighted at first', async () => {
      render(<Harness />);
      await typeAndWait('mi');
      const box = input();
      expect(options().every(row => row.getAttribute('aria-selected') === 'false')).toBe(true);
      expect(box.getAttribute('aria-activedescendant')).toBeNull();

      key('ArrowDown');
      expect(options()[0].getAttribute('aria-selected')).toBe('true');
      expect(box.getAttribute('aria-activedescendant')).toBe(options()[0].id);
      key('ArrowDown');
      expect(options()[1].getAttribute('aria-selected')).toBe('true');
      key('ArrowDown');
      expect(options()[0].getAttribute('aria-selected')).toBe('true');
      key('ArrowUp');
      expect(options()[1].getAttribute('aria-selected')).toBe('true');
      expect(box.getAttribute('aria-activedescendant')).toBe(options()[1].id);
    });

    it('Up from nothing goes to the last row', async () => {
      render(<Harness />);
      await typeAndWait('mi');
      key('ArrowUp');
      expect(options()[1].getAttribute('aria-selected')).toBe('true');
    });

    it('Enter on a highlighted row picks it, and does not search', async () => {
      render(<Harness />);
      await typeAndWait('mi');
      key('ArrowDown');
      key('ArrowDown');
      const notSubmitted = fireEvent.keyDown(input(), { key: 'Enter' });
      expect(notSubmitted).toBe(false); // default prevented: the form is not submitted
      expect(handlers.onPickCharacter).toHaveBeenCalledWith(momoi);
      expect(handlers.handleSearch).not.toHaveBeenCalled();
    });

    it('a click picks a row, and pressing it does not take the focus from the box', async () => {
      render(<Harness />);
      await typeAndWait('mi');
      const row = options()[0];
      expect(fireEvent.mouseDown(row)).toBe(false); // default prevented: no blur
      fireEvent.click(row);
      expect(handlers.onPickCharacter).toHaveBeenCalledWith(midori);
      expect(row.getAttribute('type')).toBe('button'); // never submits the form
    });

    it('Esc closes the list only, Tab and blur close it, and it opens again with the next key', async () => {
      render(<Harness />);
      await typeAndWait('mi');
      const outerEscape = vi.fn();
      window.addEventListener('keydown', outerEscape);

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('listbox')).toBeNull();
      window.removeEventListener('keydown', outerEscape);

      key('ArrowDown');
      expect(screen.getByRole('listbox')).toBeTruthy();
      fireEvent.blur(input());
      expect(screen.queryByRole('listbox')).toBeNull();
      fireEvent.focus(input());
      expect(screen.getByRole('listbox')).toBeTruthy();
      type('mid');
      await waitFor(() => expect(suggestCalls()).toHaveLength(2));
      expect(screen.getByRole('listbox')).toBeTruthy();
    });

    it('lets Esc go on to the next view when the list is closed', async () => {
      render(<Harness />);
      await typeAndWait('mi');
      fireEvent.keyDown(window, { key: 'Escape' });
      const next = vi.fn();
      // Nothing of ours is on the stack now: the key is not stopped.
      window.addEventListener('keydown', next);
      fireEvent.keyDown(window, { key: 'Escape' });
      window.removeEventListener('keydown', next);
      expect(next).toHaveBeenCalledTimes(1);
    });

    it('leaves the keys to an IME that is composing', async () => {
      render(<Harness characters={[entry(midori)]} />);
      await typeAndWait('mi');
      key('ArrowDown', { isComposing: true });
      key('ArrowDown', { keyCode: 229 });
      expect(options().every(row => row.getAttribute('aria-selected') === 'false')).toBe(true);

      key('ArrowDown');
      expect(fireEvent.keyDown(input(), { key: 'Enter', isComposing: true })).toBe(true);
      expect(fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 })).toBe(true);
      expect(handlers.onPickCharacter).not.toHaveBeenCalled();

      type('');
      key('Backspace', { isComposing: true });
      key('Backspace', { keyCode: 229 });
      expect(handlers.onRemoveCharacter).not.toHaveBeenCalled();
    });

    it('does not ask for text the app put in the box', async () => {
      render(<Harness initialQuery="midori" />);
      fireEvent.focus(input());
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(suggestCalls()).toHaveLength(0);
      expect(screen.queryByRole('listbox')).toBeNull();
    });
  });

  describe('chips', () => {
    it('shows a chip per character with its name in the interface language, and removes it with its x', () => {
      render(<Harness characters={[entry(midori), { ...entry(momoi), name: 'Momo' }]} />);
      const chips = screen.getAllByTestId('character-chip');
      expect(chips.map(chip => chip.textContent)).toEqual(['Midori', 'Momo']);
      fireEvent.click(within(chips[1]).getByRole('button', { name: 'Remove Momo' }));
      expect(handlers.onRemoveCharacter).toHaveBeenCalledWith('d:2');
    });

    it('Backspace in an empty box removes the last chip; with text it only edits', () => {
      render(<Harness characters={[entry(midori), entry(momoi)]} />);
      key('Backspace');
      expect(handlers.onRemoveCharacter).toHaveBeenCalledWith('d:2');
      expect(handlers.onRemoveCharacter).toHaveBeenCalledTimes(1);

      type('x');
      key('Backspace');
      expect(handlers.onRemoveCharacter).toHaveBeenCalledTimes(1);
    });

    it('does not remove another chip while Backspace is held down', () => {
      render(<Harness characters={[entry(midori), entry(momoi)]} />);
      key('Backspace', { repeat: true });
      expect(handlers.onRemoveCharacter).not.toHaveBeenCalled();
    });

    it('the x of the box clears the search when only chips are there', () => {
      render(<Harness characters={[entry(midori)]} />);
      fireEvent.click(screen.getByLabelText('Clear search text'));
      expect(handlers.onClearSearch).toHaveBeenCalledTimes(1);
    });

    it('the x of the box only clears the text with no chips and no results', () => {
      render(<Harness initialQuery="cat" />);
      fireEvent.click(screen.getByLabelText('Clear search text'));
      expect(handlers.onClearSearch).not.toHaveBeenCalled();
      expect(input().value).toBe('');
    });
  });

  describe('Enter on a text that is exactly one name', () => {
    const exactMidori = { ...midori, exact: true };

    it('adds that character, with the suggestions that are loaded for the text', async () => {
      suggest.mockReturnValue([exactMidori]);
      render(<Harness />);
      await typeAndWait('才羽绿');
      fetchMock.mockClear();

      fireEvent.click(screen.getByRole('button', { name: 'Search' }));
      expect(handlers.onExactCharacter).toHaveBeenCalledWith(exactMidori, '才羽绿');
      expect(handlers.handleSearch).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('asks the backend when the loaded suggestions are for an older text', async () => {
      suggest.mockReturnValue([exactMidori]);
      render(<Harness />);
      await typeAndWait('mid');
      suggest.mockReturnValue([{ ...exactMidori, id: 'd:7' }]);
      // Typed and submitted before the pause that loads suggestions has passed.
      type('midori');
      fireEvent.submit(input().closest('form'));

      await waitFor(() => expect(handlers.onExactCharacter).toHaveBeenCalledTimes(1));
      expect(handlers.onExactCharacter).toHaveBeenCalledWith({ ...exactMidori, id: 'd:7' }, 'midori');
      expect(handlers.handleSearch).not.toHaveBeenCalled();
    });

    it('searches for words when no character matches, or two do', async () => {
      suggest.mockReturnValue([midori, momoi]);
      render(<Harness />);
      await typeAndWait('mi');
      fireEvent.submit(input().closest('form'));
      expect(handlers.handleSearch).toHaveBeenCalledTimes(1);

      suggest.mockReturnValue([exactMidori, { ...exactMidori, id: 'd:9' }]);
      type('midori');
      await waitFor(() => expect(suggestCalls()).toHaveLength(2));
      await waitFor(() => expect(options()).toHaveLength(2));
      fireEvent.submit(input().closest('form'));
      expect(handlers.handleSearch).toHaveBeenCalledTimes(2);
      expect(handlers.onExactCharacter).not.toHaveBeenCalled();
    });

    it('searches for words at once when the backend fails', async () => {
      render(<Harness />);
      fetchMock.mockRejectedValue(new Error('offline'));
      type('midori');
      fireEvent.submit(input().closest('form'));
      await waitFor(() => expect(handlers.handleSearch).toHaveBeenCalledTimes(1));
      expect(handlers.onExactCharacter).not.toHaveBeenCalled();
    });

    it('waits 400 ms at most for a slow backend, then searches for words', async () => {
      vi.useFakeTimers();
      fetchMock.mockImplementation(() => new Promise(() => {}));
      render(<Harness />);
      type('midori');
      fireEvent.submit(input().closest('form'));
      await act(async () => { await vi.advanceTimersByTimeAsync(399); });
      expect(handlers.handleSearch).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(handlers.handleSearch).toHaveBeenCalledTimes(1);
      expect(handlers.onExactCharacter).not.toHaveBeenCalled();
    });

    it('answers one submit when Enter is pressed twice, and nothing when the text changed meanwhile', async () => {
      render(<Harness />);
      suggest.mockReturnValue([exactMidori]);
      type('midori');
      fireEvent.submit(input().closest('form'));
      fireEvent.submit(input().closest('form'));
      await waitFor(() => expect(handlers.onExactCharacter).toHaveBeenCalledTimes(1));
      expect(handlers.handleSearch).not.toHaveBeenCalled();

      handlers.onExactCharacter.mockClear();
      type('another');
      fireEvent.submit(input().closest('form'));
      type('anothers');
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(handlers.onExactCharacter).not.toHaveBeenCalled();
      expect(handlers.handleSearch).not.toHaveBeenCalled();
    });

    it('browses the library for an empty box', () => {
      render(<Harness characters={[entry(midori)]} />);
      fireEvent.submit(input().closest('form'));
      expect(handlers.handleSearch).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('a pick makes a submit that is still waiting void', async () => {
      render(<Harness />);
      // The answer to the submit is slow; the list for the typed text comes first.
      let asked = 0;
      suggest.mockImplementation(async () => {
        asked += 1;
        if (asked === 1) await new Promise(resolve => setTimeout(resolve, 250));
        return [exactMidori];
      });
      fireEvent.focus(input());
      type('midori');
      fireEvent.submit(input().closest('form'));
      await screen.findByRole('listbox');
      fireEvent.click(options()[0]);
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(handlers.onPickCharacter).toHaveBeenCalledTimes(1);
      expect(handlers.onExactCharacter).not.toHaveBeenCalled();
    });
  });

  describe('the line after an exact name', () => {
    it('says what is shown and offers the words search', () => {
      render(<Harness characters={[entry(midori)]} characterNotice={{ character: entry(midori), text: '小绿' }} />);
      expect(screen.getByRole('status').textContent).toBe('Showing pictures of Midori. Search “小绿” as words instead');
      fireEvent.click(screen.getByRole('button', { name: 'Search “小绿” as words instead' }));
      expect(handlers.onSearchAsWords).toHaveBeenCalledTimes(1);
    });

    it('is not shown without characters being ready', () => {
      render(<Harness ready={false} characterNotice={{ character: entry(midori), text: 'x' }} />);
      expect(screen.queryByRole('status')).toBeNull();
    });
  });
});
