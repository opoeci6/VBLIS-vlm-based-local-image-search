import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { UsersRound } from 'lucide-react';
import '../../i18n';
import { DESKTOP_SESSION, SessionContext } from '../../session/sessionContext';
import { WindowShell } from './WindowShell';

const renderShell = ({ session = DESKTOP_SESSION } = {}) => {
  const onClose = vi.fn();
  render(
    <SessionContext.Provider value={session}>
      <WindowShell title="Things" icon={UsersRound} onClose={onClose} nav={<button type="button">A section</button>}>
        <p>The content</p>
      </WindowShell>
    </SessionContext.Provider>
  );
  return { onClose };
};

const dialog = () => screen.getByRole('dialog', { name: 'Things' });
const overlay = () => dialog().parentElement;

describe('WindowShell', () => {
  afterEach(cleanup);

  it('is a dialog with the title and an icon hidden from screen readers', () => {
    renderShell();
    const heading = within(dialog()).getByRole('heading', { name: 'Things' });
    expect(heading.querySelector('svg').getAttribute('aria-hidden')).toBe('true');
  });

  it('shows the navigation under the title and the content beside it', () => {
    renderShell();
    const nav = within(dialog()).getByRole('navigation');
    expect(within(nav).getByRole('button', { name: 'A section' })).toBeTruthy();
    expect(within(nav).queryByText('The content')).toBeNull();
    expect(within(dialog()).getByText('The content')).toBeTruthy();
  });

  it('closes with the close button', () => {
    const { onClose } = renderShell();
    const close = within(dialog()).getByRole('button', { name: 'Close' });
    expect(close.getAttribute('title')).toBe('Close');
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes with a click on the backdrop', () => {
    const { onClose } = renderShell();
    fireEvent.mouseDown(overlay());
    fireEvent.click(overlay());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open after a click inside, or a drag that starts inside and ends on the backdrop', () => {
    const { onClose } = renderShell();
    fireEvent.mouseDown(dialog());
    fireEvent.click(dialog());
    fireEvent.click(screen.getByText('The content'));
    fireEvent.mouseDown(dialog());
    fireEvent.click(overlay());
    expect(onClose).not.toHaveBeenCalled();
  });

  it('starts below the title bar of the Windows app', () => {
    renderShell();
    expect(overlay().classList.contains('app-overlay')).toBe(true);
    expect(overlay().classList.contains('top-8')).toBe(true);
  });

  it('covers the whole window in network mode', () => {
    renderShell({ session: { ...DESKTOP_SESSION, mode: 'network' } });
    expect(overlay().classList.contains('app-overlay')).toBe(true);
    expect(overlay().classList.contains('top-8')).toBe(false);
  });
});
