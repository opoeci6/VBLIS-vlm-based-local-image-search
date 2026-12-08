import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import i18n from '../../../i18n';

// jsdom has no PointerEvent: this one carries the pointerType the tree looks at.
class PointerEventStub extends MouseEvent {
  constructor(type, init = {}) {
    super(type, init);
    this.pointerType = init.pointerType ?? '';
  }
}
import { CharacterFilterTree } from './CharacterFilterTree';

const preview = (path) => ({ path, media_type: 'image', timestamp_seconds: null });

const GROUPS = [
  {
    id: 'own', kind: 'own', en: null, zh: null, count: 2,
    characters: [{ id: 's:' + 'a'.repeat(32), en: null, zh: null, name: 'Mine', own: true, count: 2, preview: preview('/p/mine.jpg') }],
  },
  {
    id: 'blue_archive', kind: 'series', en: 'Blue Archive', zh: '蔚蓝档案', count: 61,
    characters: [
      { id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false, count: 23, preview: preview('/p/midori.jpg') },
      { id: 'd:2', en: 'Momoi', zh: '才羽桃井', name: null, own: false, count: 1203, preview: preview('/p/momoi.jpg') },
    ],
  },
  {
    id: 'other', kind: 'other', en: null, zh: null, count: 5,
    characters: [{ id: 'd:3', en: 'No Picture', zh: null, name: null, own: false, count: 5, preview: null }],
  },
];

const manyGroups = (n) => [{
  id: 'big', kind: 'series', en: 'Big Series', zh: '大系列', count: n,
  characters: Array.from({ length: n }, (_, i) => ({
    id: `d:${100 + i}`, en: `Character ${i}`, zh: i === 3 ? '特别角色' : null, name: i === 4 ? 'Nickname' : null, own: false, count: 1, preview: null,
  })),
}];

const entry = (id) => ({ id, en: id, zh: null, name: null, own: false });

describe('CharacterFilterTree', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const expand = (name) => fireEvent.click(screen.getByRole('button', { name: `Expand ${name}` }));
  const renderTree = (props = {}) => {
    const onToggle = vi.fn();
    const utils = render(<CharacterFilterTree groups={GROUPS} selected={[]} onToggle={onToggle} {...props} />);
    return { ...utils, onToggle };
  };

  it('lists the groups with their counts, collapsed, and names the user and other groups', () => {
    renderTree();
    expect(screen.getByRole('button', { name: 'Expand Your characters' }).textContent).toBe('Your characters2');
    expect(screen.getByRole('button', { name: 'Expand Blue Archive' }).textContent).toBe('Blue Archive61');
    expect(screen.getByRole('button', { name: 'Expand Other' }).textContent).toBe('Other5');
    expect(screen.queryByRole('button', { name: /Midori/ })).toBeNull();
  });

  it('shows the series in Chinese in a Chinese interface, and the characters by their Chinese names', async () => {
    await i18n.changeLanguage('zh-CN');
    try {
      renderTree();
      expect(screen.getByRole('button', { name: '展开 蔚蓝档案' })).toBeTruthy();
      expect(screen.getByRole('button', { name: '展开 我的角色' })).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: '展开 蔚蓝档案' }));
      expect(screen.getByRole('button', { name: /^才羽绿/ })).toBeTruthy();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('expands a group, and a group is not something to select', () => {
    renderTree();
    expand('Blue Archive');
    const group = screen.getByRole('button', { name: 'Collapse Blue Archive' });
    expect(group.getAttribute('aria-expanded')).toBe('true');
    expect(group.getAttribute('aria-pressed')).toBeNull();
    expect(screen.getByRole('button', { name: 'Midori 23' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Momoi 1,203' })).toBeTruthy();
    fireEvent.click(group);
    expect(screen.queryByRole('button', { name: /Midori/ })).toBeNull();
  });

  it('toggles a character with a check, and shows the selected ones as pressed', () => {
    const { onToggle } = renderTree({ selected: [entry('d:2')] });
    expand('Blue Archive');
    expect(screen.getByRole('button', { name: /^Momoi/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /^Midori/ }).getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(screen.getByRole('button', { name: /^Midori/ }));
    expect(onToggle).toHaveBeenCalledWith(GROUPS[1].characters[0]);
  });

  describe('the find field', () => {
    it('appears from 13 characters on, and matches every name', () => {
      const { rerender } = renderTree({ groups: manyGroups(12) });
      expect(screen.queryByRole('searchbox')).toBeNull();
      rerender(<CharacterFilterTree groups={manyGroups(13)} selected={[]} onToggle={() => {}} />);
      const field = screen.getByRole('searchbox', { name: 'Find in list' });

      fireEvent.change(field, { target: { value: 'character 12' } });
      expect(screen.getAllByRole('button', { name: /^Character/ })).toHaveLength(1);

      fireEvent.change(field, { target: { value: '特别' } });
      expect(screen.getAllByRole('button', { name: /^Character/ }).map(row => row.textContent)).toEqual(['Character 31']);

      fireEvent.change(field, { target: { value: 'NICKNAME' } });
      expect(screen.getAllByRole('button', { name: /^Nickname/ }).map(row => row.textContent)).toEqual(['Nickname1']);

      fireEvent.change(field, { target: { value: 'big series' } });
      expect(screen.getAllByRole('button', { pressed: false })).toHaveLength(13);

      fireEvent.change(field, { target: { value: 'nobody' } });
      expect(screen.getByText('No character matches.')).toBeTruthy();
    });
  });

  describe('the limit', () => {
    it('disables the unselected characters with a hint at ten, and keeps the selected ones usable', () => {
      const selected = Array.from({ length: 10 }, (_, i) => entry(`d:${200 + i}`));
      selected[0] = entry('d:1');
      renderTree({ selected });
      expand('Blue Archive');
      expect(screen.getByText('You can pick up to 10 characters.')).toBeTruthy();
      expect(screen.getByRole('button', { name: /^Midori/ }).hasAttribute('disabled')).toBe(false);
      expect(screen.getByRole('button', { name: /^Momoi/ }).hasAttribute('disabled')).toBe(true);
    });

    it('has no hint below ten', () => {
      renderTree({ selected: [entry('d:1')] });
      expand('Blue Archive');
      expect(screen.queryByText(/You can pick up to/)).toBeNull();
      expect(screen.getByRole('button', { name: /^Momoi/ }).hasAttribute('disabled')).toBe(false);
    });
  });

  describe('the preview picture', () => {
    const hover = (name, init = {}) => fireEvent.pointerEnter(screen.getByRole('button', { name }), { pointerType: 'mouse', ...init });
    const wait = (ms = 400) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const shown = () => screen.queryByTestId('character-preview');

    beforeEach(() => {
      vi.useFakeTimers();
      vi.stubGlobal('PointerEvent', PointerEventStub);
      // Room beside the "panel": the tree itself has no dialog around it, so the row's own box stands in.
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
      vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 100, right: 400, top: 300, bottom: 330, width: 300, height: 30 });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('shows after a short delay, beside the row, and leaves with the pointer', async () => {
      renderTree();
      expand('Blue Archive');
      hover('Midori 23');
      expect(shown()).toBeNull();
      await wait(300);
      expect(shown()).toBeNull();
      await wait(100);
      const image = shown();
      expect(image.parentElement).toBe(document.body);
      expect(image.getAttribute('src')).toContain('/image?path=%2Fp%2Fmidori.jpg&size=thumbnail');
      expect(image.className).toContain('pointer-events-none');
      expect(image.style.left).toBe('412px');

      fireEvent.pointerLeave(screen.getByRole('button', { name: 'Midori 23' }));
      expect(shown()).toBeNull();
    });

    it('does not show when the pointer leaves before the delay, or for a character without a picture', async () => {
      renderTree();
      expand('Blue Archive');
      hover('Midori 23');
      await wait(200);
      fireEvent.pointerLeave(screen.getByRole('button', { name: 'Midori 23' }));
      await wait(400);
      expect(shown()).toBeNull();

      expand('Other');
      hover('No Picture 5');
      await wait(400);
      expect(shown()).toBeNull();
    });

    it('is never shown for a touch or a pen, nor for the focus a tap gives', async () => {
      renderTree();
      expand('Blue Archive');
      hover('Midori 23', { pointerType: 'touch' });
      fireEvent.focus(screen.getByRole('button', { name: 'Midori 23' }));
      await wait(500);
      expect(shown()).toBeNull();
      hover('Momoi 1,203', { pointerType: 'pen' });
      await wait(500);
      expect(shown()).toBeNull();
    });

    it('is shown for the keyboard focus, and goes with the blur', async () => {
      renderTree();
      expand('Blue Archive');
      fireEvent.focus(screen.getByRole('button', { name: 'Momoi 1,203' }));
      await wait();
      expect(shown()).not.toBeNull();
      fireEvent.blur(screen.getByRole('button', { name: 'Momoi 1,203' }));
      expect(shown()).toBeNull();
    });

    it('goes away on a scroll, on Escape or another key, and with the tree', async () => {
      const { unmount } = renderTree();
      expand('Blue Archive');
      hover('Midori 23');
      await wait();
      fireEvent.scroll(document.body);
      expect(shown()).toBeNull();

      hover('Midori 23');
      await wait();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(shown()).toBeNull();

      hover('Midori 23');
      await wait();
      expect(shown()).not.toBeNull();
      unmount();
      expect(shown()).toBeNull();
    });

    it('shows nothing when the picture does not load, and nothing when there is no room', async () => {
      renderTree();
      expand('Blue Archive');
      hover('Midori 23');
      await wait();
      fireEvent.error(shown());
      expect(shown()).toBeNull();

      // No room on either side (a phone's sheet).
      Element.prototype.getBoundingClientRect.mockReturnValue({ left: 0, right: 1190, top: 300, bottom: 330, width: 1190, height: 30 });
      hover('Momoi 1,203');
      await wait();
      expect(shown()).toBeNull();
    });
  });

  it('lists a group of your own characters through its toggles', () => {
    const { onToggle } = renderTree();
    expand('Your characters');
    const row = screen.getByRole('button', { name: 'Mine 2' });
    fireEvent.click(row);
    expect(onToggle).toHaveBeenCalledWith(GROUPS[0].characters[0]);
    expect(within(row).getByText('Mine')).toBeTruthy();
  });
});
