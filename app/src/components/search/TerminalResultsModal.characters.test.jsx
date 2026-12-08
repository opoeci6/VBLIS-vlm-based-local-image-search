import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { setNetworkModeForTests } from '../../config';
import { resetBackToCloseForTests } from '../../hooks/useBackToClose';
import { resetEscapeKeyForTests } from '../../hooks/useEscapeKey';
import { TerminalResultsModal } from './TerminalResultsModal';

const images = [{ path: '/pics/a.jpg', media_type: 'image', score: 0.5, id: 'a' }];
const midori = { id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false };
const momoi = { id: 'd:2', en: 'Momoi', zh: null, name: 'Momo', own: false };

const props = (overrides = {}) => ({
  showSearchResults: true,
  results: images,
  uiTheme: 'terminal',
  handleCloseSearchResults: vi.fn(),
  imageSearchContext: null,
  query: '',
  videoGroups: [],
  imageResults: images,
  visibleImageResults: images,
  visibleResultsCount: 80,
  setVisibleResultsCount: vi.fn(),
  sentinelTerminalRef: { current: null },
  setSelectedVideoGroup: vi.fn(),
  setSelectedImage: vi.fn(),
  ...overrides,
});

describe('TerminalResultsModal: characters', () => {
  beforeEach(() => {
    setNetworkModeForTests(false);
    resetBackToCloseForTests();
    resetEscapeKeyForTests();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('puts the characters first in the chip row, before the filters', () => {
    const filterChips = [{ key: 'media', label: 'Images only', onRemove: vi.fn() }];
    render(<TerminalResultsModal {...props({ filterChips, characters: [midori, momoi], onRemoveCharacter: vi.fn() })} />);
    const group = screen.getByRole('group', { name: 'Active filters' });
    const labels = within(group).getAllByText(/./).filter(node => node.tagName === 'SPAN' && node.children.length === 0).map(node => node.textContent);
    expect(labels).toEqual(['Midori', 'Momo', 'Images only']);
  });

  it('removes a character through its chip', () => {
    const onRemoveCharacter = vi.fn();
    render(<TerminalResultsModal {...props({ filterChips: [], characters: [midori, momoi], onRemoveCharacter })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Momo' }));
    expect(onRemoveCharacter).toHaveBeenCalledWith('d:2');
  });

  it('offers the words search after an exact name, since the console covers the search box', () => {
    const onSearchAsWords = vi.fn();
    render(<TerminalResultsModal {...props({ filterChips: [], characters: [midori], onRemoveCharacter: vi.fn(), characterNotice: { character: midori, text: 'midori' }, onSearchAsWords })} />);
    expect(screen.getByTestId('character-notice').textContent).toContain('Showing pictures of Midori.');
    fireEvent.click(screen.getByRole('button', { name: /as words instead/ }));
    expect(onSearchAsWords).toHaveBeenCalledTimes(1);
  });

  it('shows nothing extra without characters', () => {
    expect(screen.queryByTestId('character-notice')).toBeNull();
    render(<TerminalResultsModal {...props({ filterChips: [] })} />);
    expect(screen.queryByRole('group', { name: 'Active filters' })).toBeNull();
  });

  it('keeps the filter chips as they were when there are no characters', () => {
    const onRemove = vi.fn();
    render(<TerminalResultsModal {...props({ filterChips: [{ key: 'media', label: 'Images only', onRemove }] })} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove filter: Images only' }));
    expect(onRemove).toHaveBeenCalledTimes(1);
  });
});
