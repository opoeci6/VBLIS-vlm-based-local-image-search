import { createElement as h, useState } from 'react';
import { render } from '@testing-library/react';
import { vi } from 'vitest';
import { CharactersWindow } from '../components/characters/window/CharactersWindow';
import { ReplicaContext } from '../session/replicaContext';
import { DESKTOP_SESSION, SessionContext } from '../session/sessionContext';
import { toggleCharacter } from '../utils/characterNames';

// A Characters window that opens and closes like in the app, with the choice of characters kept in state as
// useSearchFilters keeps it. `spies` records what the window asks of the app.

export const VIEWER = { ...DESKTOP_SESSION, mode: 'network', role: 'viewer', isOwner: false };

function Harness({ spies, initialSelected, startSection, session, readOnly }) {
  const [open, setOpen] = useState(true);
  const [selected, setSelected] = useState(initialSelected);
  return h(
    SessionContext.Provider,
    { value: session },
    h(
      ReplicaContext.Provider,
      { value: { readOnly, replica: null } },
      h('button', { type: 'button', onClick: () => setOpen(true) }, 'reopen'),
      h(CharactersWindow, {
        isOpen: open,
        startSection,
        selected,
        uiTheme: 'modern',
        onClose: () => { spies.onClose(); setOpen(false); },
        onToggle: (character) => { spies.onToggle(character); setSelected((previous) => toggleCharacter(previous, character)); },
        onClear: () => setSelected([]),
        onShow: spies.onShow,
        onLoaded: spies.onLoaded,
        onOpenPicture: spies.onOpenPicture,
        setToast: spies.setToast,
      })
    )
  );
}

export const renderWindow = ({ session = DESKTOP_SESSION, readOnly = false, startSection = 'all', selected = [] } = {}) => {
  const spies = { onClose: vi.fn(), onToggle: vi.fn(), onShow: vi.fn(), onLoaded: vi.fn(), onOpenPicture: vi.fn(), setToast: vi.fn() };
  const view = render(h(Harness, { spies, initialSelected: selected, startSection, session, readOnly }));
  return { ...spies, ...view };
};
