import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18n from '../../i18n';
import { resetEscapeKeyForTests, useEscapeKey } from '../../hooks/useEscapeKey';
import { CharacterPicker } from './CharacterPicker';

const MIDORI = {
  id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false, count: 23, exact: false,
  series: [{ id: 'blue_archive', en: 'Blue Archive', zh: '蔚蓝档案' }],
};
const MOMOI = { id: 'd:2', en: 'Momoi', zh: '才羽桃井', name: null, own: false, count: 0, exact: false, series: [] };
const MINE = { id: 's:ab12', en: null, zh: null, name: 'Mine', own: true, count: 3, exact: false, series: [] };

let suggestionsFor;

const answer = (suggestions) => ({ ok: true, status: 200, json: async () => ({ suggestions }) });

beforeEach(() => {
  suggestionsFor = vi.fn(() => [MIDORI, MOMOI]);
  vi.stubGlobal('fetch', vi.fn(async (url) => answer(suggestionsFor(new URL(url).searchParams.get('q')))));
});

afterEach(() => {
  cleanup();
  resetEscapeKeyForTests();
  vi.unstubAllGlobals();
});

const renderPicker = (props = {}) => {
  // No onCreate unless the test passes one: it adds a Create row to the list.
  const handlers = { onPick: vi.fn(), onCancel: vi.fn() };
  const view = render(<CharacterPicker {...handlers} {...props} />);
  return { ...handlers, ...view, input: screen.getByRole('combobox') };
};

const type = (input, value) => fireEvent.change(input, { target: { value } });
const options = () => screen.queryAllByRole('option');
const typeAndWait = async (input, value, count) => {
  type(input, value);
  await waitFor(() => expect(options()).toHaveLength(count));
};
const key = (input, name, init = {}) => fireEvent.keyDown(input, { key: name, ...init });

describe('CharacterPicker', () => {
  it('asks for characters with and without pictures, after typing, and lists them', async () => {
    const { input } = renderPicker();
    expect(input.getAttribute('aria-expanded')).toBe('false');
    await typeAndWait(input, 'mi', 2);
    const params = new URL(fetch.mock.calls.at(-1)[0]).searchParams;
    expect([params.get('q'), params.get('all')]).toEqual(['mi', '1']);
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-controls')).toBe(screen.getByRole('listbox').id);
    // Name, the other name in brackets, the series and the number of pictures.
    const [first, second] = options();
    expect(first.textContent).toBe('Midori (才羽绿) · Blue Archive23 pictures');
    expect(second.textContent).toBe('Momoi (才羽桃井)');
  });

  it('names a character the way the interface language does', async () => {
    await i18n.changeLanguage('zh-CN');
    const { input } = renderPicker();
    await typeAndWait(input, 'mi', 2);
    expect(options()[0].textContent).toBe('才羽绿 (Midori) · 蔚蓝档案23 张图片');
    expect(input.getAttribute('placeholder')).toBe('角色名称');
  });

  it('shows the name the user gave a character, and uses the given placeholder', async () => {
    suggestionsFor.mockReturnValue([{ ...MIDORI, name: '小绿' }]);
    const { input } = renderPicker({ placeholder: 'Pick one' });
    expect(input.getAttribute('placeholder')).toBe('Pick one');
    await typeAndWait(input, 'x', 1);
    expect(options()[0].textContent).toContain('小绿');
  });

  it('shows nothing for an empty text and asks nothing', async () => {
    const { input } = renderPicker();
    type(input, '   ');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
    expect(fetch).not.toHaveBeenCalled();
    expect(options()).toHaveLength(0);
  });

  it('focuses the field with autoFocus', () => {
    const { input } = renderPicker({ autoFocus: true });
    expect(document.activeElement).toBe(input);
  });

  describe('picking', () => {
    it('picks with the mouse, keeps the focus on the field, and clears it', async () => {
      const { input, onPick } = renderPicker({ autoFocus: true });
      await typeAndWait(input, 'mi', 2);
      const mouseDown = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
      options()[1].dispatchEvent(mouseDown);
      expect(mouseDown.defaultPrevented).toBe(true);
      fireEvent.click(options()[1]);
      expect(onPick).toHaveBeenCalledWith(MOMOI);
      expect(input.value).toBe('');
      expect(options()).toHaveLength(0);
    });

    it('moves with the arrow keys, wraps around, and picks the highlighted row with Enter', async () => {
      const { input, onPick } = renderPicker();
      await typeAndWait(input, 'mi', 2);
      expect(input.getAttribute('aria-activedescendant')).toBeNull();
      key(input, 'ArrowDown');
      expect(input.getAttribute('aria-activedescendant')).toBe(options()[0].id);
      expect(options()[0].getAttribute('aria-selected')).toBe('true');
      key(input, 'ArrowDown');
      key(input, 'ArrowDown');
      expect(input.getAttribute('aria-activedescendant')).toBe(options()[0].id);
      key(input, 'ArrowUp');
      expect(input.getAttribute('aria-activedescendant')).toBe(options()[1].id);
      key(input, 'Enter');
      expect(onPick).toHaveBeenCalledWith(MOMOI);
    });

    it('starts from the last row with ArrowUp', async () => {
      const { input } = renderPicker();
      await typeAndWait(input, 'mi', 2);
      key(input, 'ArrowUp');
      expect(input.getAttribute('aria-activedescendant')).toBe(options()[1].id);
    });

    it('prevents the default action of the keys it handles', async () => {
      const { input } = renderPicker();
      await typeAndWait(input, 'mi', 2);
      const down = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true });
      input.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
      input.dispatchEvent(enter);
      expect(enter.defaultPrevented).toBe(true);
    });

    it('highlights the row under the mouse', async () => {
      const { input } = renderPicker();
      await typeAndWait(input, 'mi', 2);
      fireEvent.mouseEnter(options()[1]);
      expect(input.getAttribute('aria-activedescendant')).toBe(options()[1].id);
    });

    it('takes the one exact match with Enter when nothing is highlighted', async () => {
      suggestionsFor.mockReturnValue([{ ...MIDORI, exact: true }, MOMOI]);
      const { input, onPick } = renderPicker();
      await typeAndWait(input, 'midori', 2);
      key(input, 'Enter');
      expect(onPick).toHaveBeenCalledWith({ ...MIDORI, exact: true });
    });

    it('does nothing on Enter when nothing is highlighted and nothing is exact', async () => {
      const onCreate = vi.fn();
      const { input, onPick } = renderPicker({ onCreate });
      await typeAndWait(input, 'mi', 3);
      key(input, 'Enter');
      expect(onPick).not.toHaveBeenCalled();
      expect(onCreate).not.toHaveBeenCalled();
    });

    it('ignores keys while disabled', async () => {
      const { input, rerender, onPick, onCancel } = renderPicker();
      await typeAndWait(input, 'mi', 2);
      rerender(<CharacterPicker onPick={onPick} onCancel={onCancel} disabled />);
      expect(input.disabled).toBe(true);
      fireEvent.click(options()[0]);
      expect(onPick).not.toHaveBeenCalled();
    });
  });

  describe('input method (IME)', () => {
    it.each([
      ['isComposing', { isComposing: true }],
      ['keyCode 229', { keyCode: 229 }],
    ])('ignores Enter and the arrows while composing (%s)', async (_label, init) => {
      const { input, onPick } = renderPicker();
      await typeAndWait(input, 'mi', 2);
      key(input, 'ArrowDown', init);
      expect(input.getAttribute('aria-activedescendant')).toBeNull();
      key(input, 'ArrowDown');
      expect(input.getAttribute('aria-activedescendant')).toBe(options()[0].id);
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
      input.dispatchEvent(enter);
      expect(onPick).not.toHaveBeenCalled();
      // The input method gets the key: the picker must not swallow it.
      expect(enter.defaultPrevented).toBe(false);
      key(input, 'Enter');
      expect(onPick).toHaveBeenCalledTimes(1);
    });
  });

  describe('Esc', () => {
    it('calls onCancel, and only the picker (the view on top) reacts', () => {
      const below = vi.fn();
      const Below = () => { useEscapeKey(true, below); return null; };
      const onCancel = vi.fn();
      render(<><Below /><CharacterPicker onCancel={onCancel} /></>);
      const onDocument = vi.fn();
      document.addEventListener('keydown', onDocument);
      fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
      document.removeEventListener('keydown', onDocument);
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(below).not.toHaveBeenCalled();
      expect(onDocument).not.toHaveBeenCalled();
    });

    it('hands Esc back to the view below once it is gone', () => {
      const below = vi.fn();
      const Below = () => { useEscapeKey(true, below); return null; };
      const onCancel = vi.fn();
      const { rerender } = render(<><Below /><CharacterPicker onCancel={onCancel} /></>);
      rerender(<Below />);
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(below).toHaveBeenCalledTimes(1);
      expect(onCancel).not.toHaveBeenCalled();
    });

    it('does not take Esc without an onCancel', () => {
      const below = vi.fn();
      const Below = () => { useEscapeKey(true, below); return null; };
      render(<><Below /><CharacterPicker /></>);
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(below).toHaveBeenCalledTimes(1);
    });
  });

  describe('creating', () => {
    it('offers Create "name" when no character matches exactly, as the last row', async () => {
      const onCreate = vi.fn();
      const { input, onPick } = renderPicker({ onCreate });
      await typeAndWait(input, ' Kaya ', 3);
      const create = options()[2];
      expect(create.textContent).toBe('Create “Kaya”');
      fireEvent.click(create);
      expect(onCreate).toHaveBeenCalledWith('Kaya');
      expect(onPick).not.toHaveBeenCalled();
      expect(input.value).toBe('');
    });

    it('keeps Create in sight, and scrolls the list for the arrow keys but not for the mouse', async () => {
      const scrolled = vi.fn();
      const original = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function scroll() { scrolled(this.textContent); };
      try {
        const { input } = renderPicker({ onCreate: vi.fn() });
        await typeAndWait(input, 'Kaya', 3);
        expect(options()[2].className).toContain('sticky');
        fireEvent.mouseEnter(options()[1]);
        expect(scrolled).not.toHaveBeenCalled();
        key(input, 'ArrowDown');
        expect(scrolled.mock.calls).toEqual([['Create “Kaya”']]);
      } finally {
        Element.prototype.scrollIntoView = original;
      }
    });

    it('creates from the keyboard once the row is highlighted', async () => {
      suggestionsFor.mockReturnValue([]);
      const onCreate = vi.fn();
      const { input } = renderPicker({ onCreate });
      await typeAndWait(input, 'Kaya', 1);
      key(input, 'Enter');
      expect(onCreate).not.toHaveBeenCalled();
      key(input, 'ArrowDown');
      key(input, 'Enter');
      expect(onCreate).toHaveBeenCalledWith('Kaya');
    });

    it('offers nothing to create when a character matches exactly', async () => {
      suggestionsFor.mockReturnValue([{ ...MIDORI, exact: true }]);
      const { input } = renderPicker({ onCreate: vi.fn() });
      await typeAndWait(input, 'Midori', 1);
      expect(screen.queryByText(/Create/)).toBeNull();
    });

    it('offers nothing to create when the exact match is hidden by excludeIds (the name would be a duplicate)', async () => {
      suggestionsFor.mockReturnValue([{ ...MIDORI, exact: true }, MOMOI]);
      const { input } = renderPicker({ excludeIds: ['d:1'], onCreate: vi.fn() });
      await typeAndWait(input, 'Midori', 1);
      expect(options()[0].textContent).toContain('Momoi');
      expect(screen.queryByText(/Create/)).toBeNull();
    });

    it('offers nothing to create without onCreate', async () => {
      const { input } = renderPicker();
      await typeAndWait(input, 'Kaya', 2);
      expect(screen.queryByText(/Create/)).toBeNull();
    });

    it('does not offer Create from the suggestions of an older text', async () => {
      let release;
      suggestionsFor.mockReturnValueOnce([MIDORI]);
      const { input } = renderPicker({ onCreate: vi.fn() });
      await typeAndWait(input, 'mi', 2);
      fetch.mockImplementationOnce(() => new Promise((resolve) => {
        release = () => resolve(answer([]));
      }));
      type(input, 'mid');
      await waitFor(() => expect(release).toBeTypeOf('function'));
      // The old rows stay, Create for "mid" must wait for the answer about "mid".
      expect(options().map(option => option.textContent)).not.toContain('Create “mid”');
      expect(screen.queryByText(/Create/)).toBeNull();
      await act(async () => { release(); });
      await waitFor(() => expect(screen.getByText('Create “mid”')).toBeTruthy());
    });
  });

  describe('excluding', () => {
    it('leaves out the characters in excludeIds', async () => {
      const { input } = renderPicker({ excludeIds: ['d:1'] });
      await typeAndWait(input, 'mi', 1);
      expect(options()[0].textContent).toContain('Momoi');
      expect(screen.queryByText(/Midori/)).toBeNull();
    });
  });

  describe('no matches and a failing backend', () => {
    it('says so when nothing matches and nothing can be created', async () => {
      suggestionsFor.mockReturnValue([]);
      const { input } = renderPicker();
      type(input, 'zzz');
      expect((await screen.findByRole('status')).textContent).toBe('No matching characters');
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(input.getAttribute('aria-expanded')).toBe('false');
    });

    it('does not say it while the first answer is on its way', () => {
      const { input } = renderPicker();
      type(input, 'zzz');
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('keeps working when the backend refuses: no rows, no crash, and Create stays possible', async () => {
      fetch.mockImplementation(async () => ({ ok: false, status: 409, json: async () => ({ code: 'not_ready' }) }));
      const onCreate = vi.fn();
      const { input } = renderPicker({ onCreate });
      type(input, 'Kaya');
      const create = await screen.findByRole('option');
      expect(create.textContent).toBe('Create “Kaya”');
      fireEvent.click(create);
      expect(onCreate).toHaveBeenCalledWith('Kaya');
    });

    it('keeps working when the request itself fails', async () => {
      fetch.mockImplementation(async () => { throw new TypeError('network down'); });
      const { input } = renderPicker();
      type(input, 'zzz');
      expect((await screen.findByRole('status')).textContent).toBe('No matching characters');
    });
  });

  describe('look', () => {
    it('gives a list that scrolls, and rows of 40 px or more', async () => {
      const { input } = renderPicker({ tone: 'dark' });
      await typeAndWait(input, 'mi', 2);
      const list = screen.getByRole('listbox');
      expect(list.className).toContain('max-h-56');
      expect(list.className).toContain('overflow-y-auto');
      expect(within(list).getAllByRole('option').every(row => row.className.includes('min-h-10'))).toBe(true);
    });

    it('marks the rows so the terminal look can invert the highlighted one', async () => {
      const { input } = renderPicker();
      await typeAndWait(input, 'mi', 2);
      expect(options().every(row => row.classList.contains('char-option'))).toBe(true);
    });

    it('lists the user’s own characters by name', async () => {
      suggestionsFor.mockReturnValue([MINE]);
      const { input } = renderPicker();
      await typeAndWait(input, 'Mine', 1);
      expect(options()[0].textContent).toBe('Mine3 pictures');
    });
  });
});
