import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useMarqueeActive } from '../../hooks/useMarqueeActive';
import { Marquee } from './Marquee';

// A card: the pointer over it, or keyboard focus on a button in it, makes its long line scroll.
function Card({ text }) {
  const { active, events } = useMarqueeActive();
  return (
    <div data-testid="card" {...events}>
      <button type="button">details</button>
      <Marquee active={active} text={text} />
    </div>
  );
}

const LONG = 'A very long name that does not fit';
const moving = () => document.querySelector('.marquee-run');

// jsdom has no layout: say how wide the line is and how much room it has.
const layout = (scrollWidth, clientWidth) => {
  Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get: () => scrollWidth });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => clientWidth });
};

// Whether the browser counts the focus as coming from the keyboard (:focus-visible)
const focusVisible = (keyboard) => {
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function match(selector) {
    return selector === ':focus-visible' ? keyboard : matches.call(this, selector);
  });
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete HTMLElement.prototype.scrollWidth;
  delete HTMLElement.prototype.clientWidth;
});

describe('Marquee', () => {
  it('ends in an ellipsis at rest and moves nothing', () => {
    layout(300, 100);
    render(<Card text={LONG} />);
    expect(screen.getByText(LONG).parentElement.className).toContain('truncate');
    expect(moving()).toBeNull();
  });

  it('scrolls to the end and back while the card is hovered, and stops when the pointer leaves', () => {
    layout(300, 100);
    render(<Card text={LONG} />);
    fireEvent.mouseEnter(screen.getByTestId('card'));
    const line = moving();
    expect(line).not.toBeNull();
    expect(line.textContent).toBe(LONG);
    // As far as the text sticks out (plus a pixel or two), and slower for a longer way
    expect(line.style.getPropertyValue('--marquee-shift')).toBe('-202px');
    expect(line.style.animationDuration).toBe('6.6s');
    expect(line.parentElement.className).not.toContain('truncate');
    fireEvent.mouseLeave(screen.getByTestId('card'));
    expect(moving()).toBeNull();
    expect(screen.getByText(LONG).parentElement.className).toContain('truncate');
  });

  it('moves nothing when the text fits, even while hovered', () => {
    layout(100, 100);
    render(<Card text="Short" />);
    fireEvent.mouseEnter(screen.getByTestId('card'));
    expect(moving()).toBeNull();
  });

  it('scrolls on keyboard focus, and stops when the focus leaves', () => {
    layout(300, 100);
    focusVisible(true);
    render(<Card text={LONG} />);
    fireEvent.focus(screen.getByRole('button', { name: 'details' }));
    expect(moving()).not.toBeNull();
    fireEvent.blur(screen.getByRole('button', { name: 'details' }));
    expect(moving()).toBeNull();
  });

  it('does not scroll on the focus a mouse click gives to a button of the card', () => {
    layout(300, 100);
    focusVisible(false);
    render(<Card text={LONG} />);
    fireEvent.focus(screen.getByRole('button', { name: 'details' }));
    expect(moving()).toBeNull();
  });

  it('never scrolls when the system asks for less motion', () => {
    layout(300, 100);
    vi.stubGlobal('matchMedia', vi.fn((query) => ({ matches: query === '(prefers-reduced-motion: reduce)' })));
    render(<Card text={LONG} />);
    fireEvent.mouseEnter(screen.getByTestId('card'));
    expect(moving()).toBeNull();
    expect(screen.getByText(LONG).parentElement.className).toContain('truncate');
  });
});
