import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../../i18n';
import { resetEscapeKeyForTests } from '../../hooks/useEscapeKey';
import { PeopleMenu, PeopleTabs } from './PeopleNav';

// The navigation with every section.

const SECTIONS = ['people', 'unnamed', 'questions', 'hidden'];
const COUNTS = { people: 1200, unnamed: 3, questions: undefined, hidden: 0 };

afterEach(() => {
  cleanup();
  resetEscapeKeyForTests();
});

describe('PeopleTabs', () => {
  it('shows each section with its count, and moves with the arrow keys', () => {
    const onSelect = vi.fn();
    render(<PeopleTabs sections={SECTIONS} section="people" counts={COUNTS} onSelect={onSelect} />);
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['People1,200', 'Who is this?3', 'Is this also…?', 'Hidden0']);
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1, -1]);
    fireEvent.keyDown(tabs[0], { key: 'ArrowUp' });
    expect(onSelect).toHaveBeenLastCalledWith('hidden');
    expect(document.activeElement).toBe(tabs[3]);
    fireEvent.keyDown(tabs[0], { key: 'ArrowDown' });
    expect(onSelect).toHaveBeenLastCalledWith('unnamed');
  });

  it('offers the same choice as a menu', () => {
    const onSelect = vi.fn();
    render(<PeopleMenu sections={SECTIONS} section="people" counts={COUNTS} onSelect={onSelect} />);
    fireEvent.click(screen.getByRole('button', { name: /Show/ }));
    fireEvent.click(screen.getByRole('option', { name: /Hidden/ }));
    expect(onSelect).toHaveBeenCalledWith('hidden');
  });
});
