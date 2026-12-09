import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { UsersRound } from 'lucide-react';
import { resetEscapeKeyForTests, useEscapeKey } from '../../hooks/useEscapeKey';
import { SelectMenu } from './SelectMenu';

const OPTIONS = [
  { value: 'all', label: 'All', hint: '2,100' },
  { value: 'own', label: 'Your characters', hint: '4' },
  { heading: true, label: 'Series' },
  { value: 'arknights', label: 'Arknights', hint: '120' },
  { value: 'blue', label: 'Blue Archive', hint: '61' },
  { value: 'bleach', label: 'Bleach', hint: '9' },
];

afterEach(() => {
  cleanup();
  resetEscapeKeyForTests();
});

const renderMenu = (props = {}) => {
  const onChange = vi.fn();
  render(<SelectMenu value="own" onChange={onChange} options={OPTIONS} ariaLabel="Which" {...props} />);
  return { onChange, button: screen.getByRole('button') };
};

const key = (element, name, init = {}) => fireEvent.keyDown(element, { key: name, ...init });
const optionLabels = () => screen.queryAllByRole('option').map((option) => option.textContent);
const activeOption = (button) => document.getElementById(button.getAttribute('aria-activedescendant'));

describe('SelectMenu', () => {
  it('shows the chosen option with its hint, an icon and a caption, and keeps the list closed', () => {
    const { button } = renderMenu({ icon: UsersRound, label: 'Series' });
    expect(button.textContent).toBe('SeriesYour characters4');
    expect(button.getAttribute('aria-haspopup')).toBe('listbox');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(button.querySelector('svg')).not.toBeNull();
  });

  it('is named by its aria label and the current choice', () => {
    renderMenu();
    expect(screen.getByRole('button', { name: 'Which Your characters' })).toBeTruthy();
  });

  it('shows the placeholder when no option has the value', () => {
    const { button } = renderMenu({ value: '', placeholder: 'Search results' });
    expect(button.textContent).toContain('Search results');
  });

  it('opens on a click with the heading apart from the options, and marks the chosen one', () => {
    const { button } = renderMenu();
    fireEvent.click(button);
    const list = screen.getByRole('listbox');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.getAttribute('aria-controls')).toBe(list.id);
    expect(optionLabels()).toEqual(['All2,100', 'Your characters4', 'Arknights120', 'Blue Archive61', 'Bleach9']);
    expect(within(list).getByText('Series')).toBeTruthy();
    const selected = screen.getAllByRole('option').filter((option) => option.getAttribute('aria-selected') === 'true');
    expect(selected.map((option) => option.textContent)).toEqual(['Your characters4']);
    expect(activeOption(button).textContent).toBe('Your characters4');
  });

  it('chooses with the mouse, calls onChange(value) and closes', () => {
    const { onChange, button } = renderMenu();
    fireEvent.click(button);
    fireEvent.click(screen.getByText('Arknights'));
    expect(onChange).toHaveBeenCalledWith('arknights');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('does not choose a heading', () => {
    const { onChange, button } = renderMenu();
    fireEvent.click(button);
    fireEvent.click(within(screen.getByRole('listbox')).getByText('Series'));
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('listbox')).toBeTruthy();
  });

  it('closes on a mouse press outside, stays open on one inside', () => {
    renderMenu();
    fireEvent.click(screen.getByRole('button'));
    fireEvent.mouseDown(screen.getByText('Bleach'));
    expect(screen.getByRole('listbox')).toBeTruthy();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('opens with the arrow keys, on the chosen option', () => {
    const { button } = renderMenu();
    key(button, 'ArrowDown');
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(activeOption(button).textContent).toBe('Your characters4');
    key(button, 'Escape');
  });

  it('opens with Enter, which clicks the button, and chooses with Enter', () => {
    const { onChange, button } = renderMenu();
    fireEvent.click(button); // what a browser does for Enter or Space on a button
    key(button, 'ArrowDown');
    expect(activeOption(button).textContent).toBe('Arknights120');
    key(button, 'Enter');
    expect(onChange).toHaveBeenCalledWith('arknights');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('moves with the arrows over the heading, with Home and End, and chooses with Space', () => {
    const { onChange, button } = renderMenu({ value: 'all' });
    fireEvent.click(button);
    key(button, 'ArrowDown');
    key(button, 'ArrowDown');
    expect(activeOption(button).textContent).toBe('Arknights120');
    key(button, 'ArrowUp');
    expect(activeOption(button).textContent).toBe('Your characters4');
    key(button, 'End');
    expect(activeOption(button).textContent).toBe('Bleach9');
    key(button, 'ArrowDown'); // no wrapping
    expect(activeOption(button).textContent).toBe('Bleach9');
    key(button, 'Home');
    expect(activeOption(button).textContent).toBe('All2,100');
    key(button, ' ');
    expect(onChange).toHaveBeenCalledWith('all');
  });

  it('jumps with letters: the next row that starts with it, and longer words', () => {
    const { onChange, button } = renderMenu({ value: 'all' });
    fireEvent.click(button);
    key(button, 'b');
    expect(activeOption(button).textContent).toBe('Blue Archive61');
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(2000); // a new word
      key(button, 'b');
      expect(activeOption(button).textContent).toBe('Bleach9');
      key(button, 'l');
      key(button, 'u');
      expect(activeOption(button).textContent).toBe('Blue Archive61');
    } finally {
      vi.useRealTimers();
    }
    key(button, 'Enter');
    expect(onChange).toHaveBeenCalledWith('blue');
  });

  it('closes with Tab, without choosing', () => {
    const { onChange, button } = renderMenu();
    fireEvent.click(button);
    key(button, 'Tab');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('closes only itself with Esc: the view under it closes with the next Esc', () => {
    const underneath = vi.fn();
    const Under = () => {
      useEscapeKey(true, underneath);
      return null;
    };
    render(<><Under /><SelectMenu value="all" onChange={() => {}} options={OPTIONS} ariaLabel="Which" /></>);
    fireEvent.click(screen.getByRole('button'));
    key(document.body, 'Escape');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(underneath).not.toHaveBeenCalled();
    key(document.body, 'Escape');
    expect(underneath).toHaveBeenCalledTimes(1);
  });

  it('does not open when disabled', () => {
    const { button } = renderMenu({ disabled: true });
    fireEvent.click(button);
    key(button, 'ArrowDown');
    expect(button.disabled).toBe(true);
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('puts its list outside parents that clip, and in the Terminal style when it is in it', () => {
    const { container } = render(
      <div className="terminal-theme">
        <div style={{ overflow: 'hidden' }}>
          <SelectMenu value="all" onChange={() => {}} options={OPTIONS} ariaLabel="Which" />
        </div>
      </div>
    );
    fireEvent.click(screen.getByRole('button'));
    const list = screen.getByRole('listbox');
    expect(container.querySelector('[style*="overflow"]').contains(list)).toBe(false);
    expect(list.parentElement.classList.contains('terminal-theme')).toBe(true);
    expect(list.className).toContain('z-[90]');
  });

  it('puts its list in the body without the Terminal style', () => {
    renderMenu();
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByRole('listbox').parentElement).toBe(document.body);
  });

  it('works as a controlled menu', () => {
    const Controlled = () => {
      const [value, setValue] = useState('all');
      return <SelectMenu value={value} onChange={setValue} options={OPTIONS} ariaLabel="Which" />;
    };
    render(<Controlled />);
    fireEvent.click(screen.getByRole('button'));
    fireEvent.click(screen.getByText('Bleach'));
    expect(screen.getByRole('button').textContent).toBe('WhichBleach9');
  });
});
