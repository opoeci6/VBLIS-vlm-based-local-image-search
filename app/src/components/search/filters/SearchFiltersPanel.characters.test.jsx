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
  characters: [
    {
      id: 'blue_archive', kind: 'series', en: 'Blue Archive', zh: '蔚蓝档案', count: 61,
      characters: [
        { id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false, count: 23, preview: { path: '/p/midori.jpg', media_type: 'image', timestamp_seconds: null } },
        { id: 'd:2', en: 'Momoi', zh: '才羽桃井', name: null, own: false, count: 40, preview: null },
      ],
    },
  ],
};

const Harness = ({ latest, charactersReady = true }) => {
  const filters = useSearchFilters({ setToast: () => {}, charactersReady });
  latest.current = filters;
  return (
    <div>
      <button type="button" data-filters-toggle="true" onClick={filters.toggleOpen}>filters-toggle</button>
      <SearchFiltersPanel filters={filters} indexedFolders={[]} />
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

    const { characters_available: _dropped, characters: _characters, ...old } = OPTIONS;
    options = old;
    await renderPanel();
    expect(screen.queryByRole('region', { name: 'Character' })).toBeNull();
  });

  it('says so when no character was found yet', async () => {
    options = { ...OPTIONS, characters: [] };
    await renderPanel();
    expect(section().getByText('No characters found in your pictures yet.')).toBeTruthy();
  });

  it('selects characters into the filters: sent, counted once, and cleared by Clear all', async () => {
    await renderPanel();
    fireEvent.click(section().getByRole('button', { name: 'Expand Blue Archive' }));
    fireEvent.click(section().getByRole('button', { name: 'Midori 23' }));
    fireEvent.click(section().getByRole('button', { name: 'Momoi 40' }));

    expect(latest.current.requestFilters).toEqual({ characters: ['d:1', 'd:2'] });
    expect(latest.current.activeCount).toBe(1);
    expect(latest.current.chips).toEqual([]);
    expect(section().getByRole('button', { name: 'Midori 23' }).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(section().getByRole('button', { name: 'Midori 23' }));
    expect(latest.current.requestFilters).toEqual({ characters: ['d:2'] });

    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(latest.current.requestFilters).toBeNull();
    expect(section().getByRole('button', { name: 'Momoi 40' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('closing the panel with Escape takes the preview picture with it', async () => {
    await renderPanel();
    fireEvent.click(section().getByRole('button', { name: 'Expand Blue Archive' }));
    vi.useFakeTimers();
    fireEvent.focus(section().getByRole('button', { name: 'Midori 23' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(screen.queryByTestId('character-preview')).not.toBeNull();

    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByTestId('character-preview')).toBeNull();
  });
});
