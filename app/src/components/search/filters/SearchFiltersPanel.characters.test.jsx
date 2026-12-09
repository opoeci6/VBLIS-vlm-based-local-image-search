import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useSearchFilters } from '../../../hooks/useSearchFilters';
import { setNetworkModeForTests } from '../../../config';
import { resetBackToCloseForTests } from '../../../hooks/useBackToClose';
import { resetEscapeKeyForTests } from '../../../hooks/useEscapeKey';
import { SearchFiltersPanel } from './SearchFiltersPanel';

const OPTIONS = {
  total_files: 100,
  with_details: 100,
  unavailable: 0,
  missing_details: 0,
  media_types: { image: 100, video: 0 },
  formats: [],
  years: [],
  registry_available: true,
  places_available: true,
  with_gps: 5,
  places: [{ id: 'JP', en: 'Japan', zh: '日本', count: 5, regions: [] }],
  characters_available: true,
  character_count: 2,
};
const MIDORI = { id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false };
const MOMOI = { id: 'd:2', en: 'Momoi', zh: '才羽桃井', name: null, own: false };

const Harness = ({ latest, charactersReady = true, onChooseCharacters }) => {
  const filters = useSearchFilters({ setToast: () => {}, charactersReady });
  latest.current = filters;
  return (
    <div>
      <button type="button" data-filters-toggle="true" onClick={filters.toggleOpen}>filters-toggle</button>
      <SearchFiltersPanel filters={filters} indexedFolders={[]} onChooseCharacters={onChooseCharacters} />
    </div>
  );
};

describe('SearchFiltersPanel: character section', () => {
  let options;
  let latest;

  beforeEach(() => {
    options = OPTIONS;
    latest = { current: null };
    vi.stubGlobal('fetch', vi.fn(async (url) => {
      const { pathname } = new URL(String(url));
      return { ok: true, json: async () => (pathname === '/search/filter-options' ? options : {}) };
    }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setNetworkModeForTests(false);
    resetBackToCloseForTests();
    resetEscapeKeyForTests();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const renderPanel = async (props = {}) => {
    const utils = render(<Harness latest={latest} {...props} />);
    fireEvent.click(screen.getByText('filters-toggle'));
    await screen.findByRole('dialog', { name: 'Search filters' });
    await waitFor(() => expect(latest.current.options).not.toBeNull());
    return utils;
  };
  const section = () => within(screen.getByRole('region', { name: 'Character' }));

  it('sits right after Place and before Orientation', async () => {
    await renderPanel();
    const titles = screen.getAllByRole('region').map(region => region.getAttribute('aria-label'));
    expect(titles.slice(0, 5)).toEqual(['Type', 'Folders', 'Date taken', 'Place', 'Character']);
    expect(titles[5]).toBe('Orientation');
  });

  it('is not there when the backend does not offer characters, or says nothing about them', async () => {
    options = { ...OPTIONS, characters_available: false };
    await renderPanel();
    expect(screen.queryByRole('region', { name: 'Character' })).toBeNull();
    cleanup();

    const { characters_available: _dropped, character_count: _count, ...old } = OPTIONS;
    options = old;
    await renderPanel();
    expect(screen.queryByRole('region', { name: 'Character' })).toBeNull();
  });

  it('is one button that opens the Characters window, with how many there are', async () => {
    const onChooseCharacters = vi.fn();
    await renderPanel({ onChooseCharacters });
    const button = section().getByRole('button');
    expect(button.textContent).toBe('Choose characters2 characters in your pictures');
    fireEvent.click(button);
    expect(onChooseCharacters).toHaveBeenCalledTimes(1);
  });

  it('is there before any character was found too: the window is where they are taught', async () => {
    options = { ...OPTIONS, character_count: 0 };
    await renderPanel();
    expect(section().getByRole('button').textContent).toBe('Choose characters0 characters in your pictures');
  });

  it('names the chosen ones, which Clear all clears', async () => {
    await renderPanel();
    act(() => {
      latest.current.addCharacter(MIDORI);
      latest.current.addCharacter(MOMOI);
    });
    expect(section().getByRole('button').textContent).toBe('Midori, MomoiChange');
    expect(latest.current.activeCount).toBe(1);
    expect(latest.current.chips).toEqual([]);

    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(latest.current.requestFilters).toBeNull();
    expect(section().getByRole('button').textContent).toContain('Choose characters');
  });
});
