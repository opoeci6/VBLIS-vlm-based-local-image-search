import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { resetEscapeKeyForTests, useEscapeKey } from '../../hooks/useEscapeKey';
import { SuggestInput } from './SuggestInput';

// What buildSeriesSuggestions makes, here in English and in Chinese
const ENGLISH = [
  { value: 'Blue Archive', label: 'Blue Archive', hint: '蔚蓝档案', match: ['Blue Archive', '蔚蓝档案'] },
  { value: 'Arknights', label: 'Arknights', hint: '明日方舟', match: ['Arknights', '明日方舟'] },
  { value: 'Bleach', label: 'Bleach', hint: '', match: ['Bleach'] },
];
const CHINESE = [
  { value: '蔚蓝档案', label: '蔚蓝档案', hint: 'Blue Archive', match: ['Blue Archive', '蔚蓝档案'] },
];

afterEach(() => {
  cleanup();
  resetEscapeKeyForTests();
});

const Controlled = ({ suggestions = ENGLISH, initial = '', onChange, newLabel = (text) => `New series "${text}"`, ...rest }) => {
  const [value, setValue] = useState(initial);
  return (
    <SuggestInput
      value={value}
      onChange={(next) => { setValue(next); onChange?.(next); }}
      suggestions={suggestions}
      newLabel={newLabel}
      ariaLabel="Series"
      {...rest}
    />
  );
};

const type = (input, value) => fireEvent.change(input, { target: { value } });
const labels = () => screen.queryAllByRole('option').map((option) => option.textContent);

describe('SuggestInput', () => {
  it('lists nothing until there is something to find, then suggestions that contain the text', () => {
    render(<Controlled />);
    const input = screen.getByRole('combobox', { name: 'Series' });
    expect(screen.queryByRole('listbox')).toBeNull();
    type(input, 'bl');
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(labels()).toEqual(['Blue Archive蔚蓝档案', 'Bleach', 'New series "bl"']);
    type(input, 'rchiv');
    expect(labels()).toEqual(['Blue Archive蔚蓝档案', 'New series "rchiv"']);
  });

  it('finds a series by its name in the other language', () => {
    render(<Controlled />);
    type(screen.getByRole('combobox'), '方舟');
    expect(labels()[0]).toBe('Arknights明日方舟');
    cleanup();
    render(<Controlled suggestions={CHINESE} />);
    type(screen.getByRole('combobox'), 'blue');
    expect(labels()[0]).toBe('蔚蓝档案Blue Archive');
  });

  it('ignores case, width and spaces', () => {
    render(<Controlled />);
    type(screen.getByRole('combobox'), 'ＢＬＵＥ  arch');
    expect(labels()[0]).toBe('Blue Archive蔚蓝档案');
  });

  it('offers New series for a text that is not a series yet, and not for an exact one', () => {
    render(<Controlled />);
    const input = screen.getByRole('combobox');
    type(input, 'My Story');
    expect(labels()).toEqual(['New series "My Story"']);
    type(input, 'blue archive');
    expect(labels()).toEqual(['Blue Archive蔚蓝档案']);
  });

  it('chooses a suggestion with the mouse: the field gets its value', () => {
    const onChange = vi.fn();
    render(<Controlled onChange={onChange} />);
    const input = screen.getByRole('combobox');
    type(input, 'ark');
    fireEvent.click(screen.getByRole('option', { name: /Arknights/ }));
    expect(input.value).toBe('Arknights');
    expect(onChange).toHaveBeenLastCalledWith('Arknights');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('chooses the New series row: the field keeps the text, trimmed', () => {
    render(<Controlled />);
    const input = screen.getByRole('combobox');
    type(input, '  My Story ');
    fireEvent.click(screen.getByRole('option', { name: /New series/ }));
    expect(input.value).toBe('My Story');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('chooses with the arrow keys and Enter, which then submits nothing', () => {
    const onSubmit = vi.fn((event) => event.preventDefault());
    render(<form onSubmit={onSubmit}><Controlled /></form>);
    const input = screen.getByRole('combobox');
    type(input, 'bl');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(document.getElementById(input.getAttribute('aria-activedescendant')).textContent).toBe('Bleach');
    const notPrevented = fireEvent.keyDown(input, { key: 'Enter' });
    expect(notPrevented).toBe(false);
    expect(input.value).toBe('Bleach');
  });

  it('leaves Enter alone while no row is highlighted, and while an input method composes', () => {
    render(<Controlled />);
    const input = screen.getByRole('combobox');
    type(input, 'bl');
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 })).toBe(true);
    expect(input.value).toBe('bl');
  });

  it('keeps free text: closing the list or leaving the field changes nothing', () => {
    render(<Controlled />);
    const input = screen.getByRole('combobox');
    type(input, 'Something else');
    fireEvent.blur(input);
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(input.value).toBe('Something else');
  });

  it('closes only its list with Esc', () => {
    const underneath = vi.fn();
    const Under = () => {
      useEscapeKey(true, underneath);
      return null;
    };
    render(<><Under /><Controlled /></>);
    type(screen.getByRole('combobox'), 'bl');
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(underneath).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(underneath).toHaveBeenCalledTimes(1);
  });

  it('opens the whole list with a click or an arrow key, whatever is in the field, and typing narrows it down', () => {
    render(<Controlled initial="Bleach" />);
    const input = screen.getByRole('combobox');
    const all = ['Blue Archive蔚蓝档案', 'Arknights明日方舟', 'Bleach'];
    fireEvent.click(input);
    expect(labels()).toEqual(all);
    type(input, 'blu');
    expect(labels()).toEqual(['Blue Archive蔚蓝档案', 'New series "blu"']);
    fireEvent.click(input);
    expect(labels()).toHaveLength(2);
    fireEvent.keyDown(input, { key: 'Tab' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(labels()).toEqual(all);
  });

  it('has no New row without newLabel', () => {
    render(<Controlled newLabel={null} />);
    type(screen.getByRole('combobox'), 'bl');
    expect(labels()).toEqual(['Blue Archive蔚蓝档案', 'Bleach']);
  });
});
