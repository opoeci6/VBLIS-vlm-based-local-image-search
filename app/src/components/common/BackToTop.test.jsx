import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../../i18n';
import { BackToTop } from './BackToTop';

// jsdom has no layout: the scroll element is a plain div whose scrollTop and clientHeight the tests set.
const makeScroller = ({ clientHeight = 600, scrollTop = 0 } = {}) => {
  const element = document.createElement('div');
  Object.defineProperty(element, 'clientHeight', { value: clientHeight, configurable: true });
  element.scrollTop = scrollTop;
  element.scrollTo = vi.fn();
  return element;
};

const scrollTo = (element, top) => {
  act(() => {
    element.scrollTop = top;
    element.dispatchEvent(new Event('scroll'));
  });
};

const button = () => screen.queryByRole('button', { name: 'Back to top' });

describe('BackToTop', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('is hidden at the top and shows after scrolling further than one visible height', () => {
    const element = makeScroller();
    render(<BackToTop scrollRef={{ current: element }} />);
    expect(button()).toBeNull();

    scrollTo(element, 600);
    expect(button()).toBeNull();
    scrollTo(element, 601);
    expect(button()).toBeTruthy();
  });

  it('is shown at once when the element is already scrolled far down', () => {
    render(<BackToTop scrollRef={{ current: makeScroller({ scrollTop: 5000 }) }} />);
    expect(button()).toBeTruthy();
  });

  it('hides again when the element is back near the top', () => {
    const element = makeScroller();
    render(<BackToTop scrollRef={{ current: element }} />);
    scrollTo(element, 3000);
    expect(button()).toBeTruthy();
    scrollTo(element, 20);
    expect(button()).toBeNull();
  });

  it('has an accessible name and title, and a touch target of at least 40 px', () => {
    render(<BackToTop scrollRef={{ current: makeScroller({ scrollTop: 5000 }) }} />);
    const found = button();
    expect(found.getAttribute('title')).toBe('Back to top');
    expect(found.className).toMatch(/\bh-11\b/);
    expect(found.className).toMatch(/\bw-11\b/);
    expect(found.className).toMatch(/focus-visible:ring-2/);
  });

  it('scrolls the element to the top smoothly, then calls onDone', () => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
    const element = makeScroller({ scrollTop: 5000 });
    const calls = [];
    element.scrollTo = vi.fn(() => calls.push('scroll'));
    const onDone = vi.fn(() => calls.push('done'));
    render(<BackToTop scrollRef={{ current: element }} onDone={onDone} />);

    fireEvent.click(button());
    expect(element.scrollTo).toHaveBeenCalledTimes(1);
    expect(element.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'smooth' });
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['scroll', 'done']);
  });

  it('does not animate when the system asks for reduced motion', () => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: true }));
    const element = makeScroller({ scrollTop: 5000 });
    render(<BackToTop scrollRef={{ current: element }} />);
    fireEvent.click(button());
    expect(element.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: 'auto' });
  });

  it('works without onDone and on an element that cannot scrollTo', () => {
    const element = makeScroller({ scrollTop: 5000 });
    element.scrollTo = undefined;
    render(<BackToTop scrollRef={{ current: element }} />);
    fireEvent.click(button());
    expect(element.scrollTop).toBe(0);
  });

  it('renders nothing while the ref holds no element, and stops listening when it unmounts', () => {
    const { container, unmount } = render(<BackToTop scrollRef={{ current: null }} />);
    expect(container.firstChild).toBeNull();
    unmount();

    const element = makeScroller();
    const remove = vi.spyOn(element, 'removeEventListener');
    const add = vi.spyOn(element, 'addEventListener');
    const second = render(<BackToTop scrollRef={{ current: element }} />);
    expect(add).toHaveBeenCalledWith('scroll', expect.any(Function), { passive: true });
    second.unmount();
    expect(remove).toHaveBeenCalledWith('scroll', expect.any(Function));
  });

  it('is named in Chinese in the zh-CN language', async () => {
    const { default: i18n } = await import('../../i18n');
    await act(() => i18n.changeLanguage('zh-CN'));
    try {
      render(<BackToTop scrollRef={{ current: makeScroller({ scrollTop: 5000 }) }} />);
      expect(screen.getByRole('button', { name: '回到顶部' })).toBeTruthy();
    } finally {
      await act(() => i18n.changeLanguage('en'));
    }
  });
});
