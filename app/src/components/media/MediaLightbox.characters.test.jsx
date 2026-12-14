import { useCallback, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18n from '../../i18n';
import { resetEscapeKeyForTests } from '../../hooks/useEscapeKey';
import { CharactersReadyContext } from '../../session/charactersContext';
import { NO_REPLICA, ReplicaContext } from '../../session/replicaContext';
import { DESKTOP_SESSION, SessionContext } from '../../session/sessionContext';
import { readOnlyMessage } from '../../utils/replica';
import { MediaLightbox } from './MediaLightbox';

// jsdom has no PointerEvent; a MouseEvent with the pointer fields is enough for React's pointer handlers.
if (typeof window.PointerEvent === 'undefined') {
  window.PointerEvent = class PointerEvent extends MouseEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 1;
      this.pointerType = init.pointerType ?? 'mouse';
    }
  };
}

const MIDORI = { id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false, source: 'auto' };
const MOMOI = { id: 'd:2', en: 'Momoi', zh: '才羽桃井', name: null, own: false, source: 'auto' };
const MINE = { id: 's:ab12', en: null, zh: null, name: 'Mine', own: true, source: 'you' };

const image = (id, path, characters) => ({ id, path, media_type: 'image', score: 0.8, characters });
const A = image(11, '/pics/a.jpg', [MIDORI, MINE]);
const B = image(12, '/pics/b.jpg', [MOMOI]);
const C = image(13, '/pics/c.jpg', undefined);
const FRAME_1 = { id: 21, path: '/v/clip.mp4', media_type: 'video', timestamp_seconds: 5, score: 0.5, characters: [MIDORI] };
const FRAME_2 = { id: 22, path: '/v/clip.mp4', media_type: 'video', timestamp_seconds: 9, score: 0.4, characters: [MIDORI] };

const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

let routes;
let setToast;
let onShowCharacter;
let controls;

beforeEach(() => {
  routes = {
    '/characters/suggest': () => reply(200, { suggestions: [] }),
    '/characters/fix': () => reply(200, { characters: [], own: null }),
    '/characters/own': () => reply(200, { character: null, characters: [], own: null }),
  };
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    const { pathname } = new URL(url);
    const handler = routes[pathname];
    if (!handler) throw new Error(`unexpected request to ${pathname}`);
    return handler(options?.body ? JSON.parse(options.body) : null);
  }));
  setToast = vi.fn();
  onShowCharacter = vi.fn();
  controls = {};
});

afterEach(() => {
  cleanup();
  resetEscapeKeyForTests();
  vi.unstubAllGlobals();
});

const posts = () => fetch.mock.calls
  .filter(([, options]) => options?.method === 'POST')
  .map(([url, options]) => [new URL(url).pathname, JSON.parse(options.body)]);

// A lightbox that really moves between the items, like the app does.
const Harness = ({ items, start = 0, ready = true, owner = true, readOnly = false, uiTheme = 'modern', showHandler = true }) => {
  const [selected, setSelected] = useState(items[start]);
  controls.select = setSelected;
  // The results the view was opened from: the app keeps the corrected list there (onCharactersChanged).
  const [results, setResults] = useState(items);
  controls.results = results;
  const onCharactersChanged = useCallback((path, characters, maybe) => {
    controls.changed?.(path, characters, maybe);
    setResults(previous => previous.map(item => (item.path === path ? { ...item, characters } : item)));
  }, []);
  const session = { ...DESKTOP_SESSION, isOwner: owner, role: owner ? 'owner' : 'viewer' };
  return (
    <SessionContext.Provider value={session}>
      <ReplicaContext.Provider value={readOnly ? { readOnly: true, replica: null } : NO_REPLICA}>
        <CharactersReadyContext.Provider value={ready}>
          <MediaLightbox
            selectedImage={selected}
            setSelectedImage={setSelected}
            setToast={setToast}
            uiTheme={uiTheme}
            navItems={results}
            onShowCharacter={showHandler ? onShowCharacter : undefined}
            onCharactersChanged={onCharactersChanged}
          />
        </CharactersReadyContext.Provider>
      </ReplicaContext.Provider>
    </SessionContext.Provider>
  );
};

const open = (props = {}) => render(<Harness items={[A, B, C]} {...props} />);
// The group has a label in the interface language: find it by role only (one group is on screen).
const names = () => within(screen.getByRole('group'))
  .queryAllByRole('button')
  .map(button => button.textContent)
  .filter(Boolean);
const group = () => screen.queryByRole('group', { name: 'Characters in this picture' });
const position = () => screen.getByText(/^\d+ \/ \d+$/).textContent;
const removeButton = (name) => screen.getByRole('button', { name: `Not this character: ${name}` });
const isOpen = () => screen.queryByAltText('Full size result') !== null;

const addViaPicker = async (typed, expectedRow) => {
  fireEvent.click(screen.getByRole('button', { name: 'Add character' }));
  const input = screen.getByRole('combobox');
  fireEvent.change(input, { target: { value: typed } });
  const row = await screen.findByRole('option', { name: expectedRow });
  fireEvent.click(row);
};

describe('the character line: who sees what', () => {
  it('shows nothing and asks nothing while finding characters is off', () => {
    open({ ready: false });
    expect(group()).toBeNull();
    expect(screen.queryByText('Midori')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('shows the characters and the owner’s buttons, asking nothing until the picker is used', () => {
    open();
    expect(names()).toEqual(['Midori', 'Mine', 'Add character']);
    expect(removeButton('Midori')).toBeTruthy();
    expect(removeButton('Mine')).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('shows just "Add character" to the owner when the picture has none', () => {
    open({ start: 2 });
    expect(names()).toEqual(['Add character']);
  });

  it('shows nothing on a photo of a place or a thing, unless it has a character', () => {
    const { unmount } = open({ items: [{ ...C, no_character: true }, B] });
    expect(group()).toBeNull();
    unmount();
    open({ items: [{ ...A, no_character: true }, B] });
    expect(names()).toEqual(['Midori', 'Mine', 'Add character']);
  });

  it('shows a viewer the characters but no buttons to change them', () => {
    open({ owner: false });
    expect(names()).toEqual(['Midori', 'Mine']);
    expect(screen.queryByRole('button', { name: /Not this character/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add character' })).toBeNull();
  });

  it('shows a viewer nothing at all for a picture without characters', () => {
    open({ owner: false, start: 2 });
    expect(group()).toBeNull();
  });

  it('shows the owner on a read-only replica the characters but no buttons to change them', () => {
    open({ readOnly: true });
    expect(names()).toEqual(['Midori', 'Mine']);
    expect(screen.queryByRole('button', { name: /Not this character/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add character' })).toBeNull();
  });

  it('shows nothing for an item from the folder window or without an id', () => {
    const { unmount } = render(<Harness items={[{ ...A, isBrowsing: true }]} />);
    expect(group()).toBeNull();
    unmount();
    render(<Harness items={[{ ...A, id: undefined }]} />);
    expect(group()).toBeNull();
  });

  it('shows it for a video frame, and for an item whose id is 0', () => {
    const { unmount } = render(<Harness items={[FRAME_1]} />);
    expect(names()).toEqual(['Midori', 'Add character']);
    unmount();
    render(<Harness items={[{ ...A, id: 0 }]} />);
    expect(names()).toContain('Add character');
  });

  it('sits in the text under the picture, below the place line', () => {
    const place = { id: 'JP', country: { en: 'Japan', zh: '日本' }, region: null, city: null };
    render(<Harness items={[{ ...A, place }]} />);
    const place$ = screen.getByText('Japan');
    expect(place$.compareDocumentPosition(group()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(group().compareDocumentPosition(screen.getByText('/pics/a.jpg')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each(['modern', 'terminal'])('renders in the %s look with 40 px tap targets on a phone', (uiTheme) => {
    open({ uiTheme });
    expect(removeButton('Midori').className).toContain('min-h-10');
    expect(removeButton('Midori').className).toContain('min-w-10');
    expect(screen.getByRole('button', { name: 'Add character' }).className).toContain('min-h-10');
    expect(screen.getByRole('button', { name: 'Midori' }).className).toContain('min-h-10');
  });

  it('wraps a long list of characters instead of pushing the picture away', () => {
    const many = Array.from({ length: 12 }, (_, index) => ({ ...MIDORI, id: `d:${100 + index}`, en: `Girl ${index}` }));
    render(<Harness items={[image(30, '/pics/many.jpg', many)]} />);
    expect(group().className).toContain('flex-wrap');
    expect(screen.getAllByRole('button', { name: /^Not this character/ })).toHaveLength(12);
  });
});

describe('names', () => {
  it('shows the name in the interface language, the other name and "added by you" in the tooltip', async () => {
    open();
    expect(screen.getByRole('button', { name: 'Midori' }).getAttribute('title')).toBe('才羽绿');
    expect(screen.getByRole('button', { name: 'Mine' }).getAttribute('title')).toBe('Added by you');
    await act(async () => { await i18n.changeLanguage('zh-CN'); });
    expect(names()).toEqual(['才羽绿', 'Mine', '添加角色']);
    expect(screen.getByRole('button', { name: '才羽绿' }).getAttribute('title')).toBe('Midori');
    expect(screen.getByRole('button', { name: 'Mine' }).getAttribute('title')).toBe('你添加的');
    expect(screen.getByRole('button', { name: '不是这个角色：才羽绿' })).toBeTruthy();
  });

  it('shows the name the user gave to a character', () => {
    render(<Harness items={[image(40, '/pics/n.jpg', [{ ...MIDORI, name: '小绿' }])]} />);
    expect(names()).toContain('小绿');
    expect(screen.getByRole('button', { name: '小绿' }).getAttribute('title')).toBe('Midori');
  });
});

describe('clicking a character', () => {
  it('calls onShowCharacter with it, without closing the view or moving', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Midori' }));
    expect(onShowCharacter).toHaveBeenCalledWith(MIDORI);
    expect(isOpen()).toBe(true);
    expect(position()).toBe('1 / 3');
  });

  it('is not a button without onShowCharacter', () => {
    open({ showHandler: false });
    expect(screen.queryByRole('button', { name: 'Midori' })).toBeNull();
    expect(screen.getByText('Midori')).toBeTruthy();
    expect(removeButton('Midori')).toBeTruthy();
  });

  it('works for a viewer', () => {
    open({ owner: false });
    fireEvent.click(screen.getByRole('button', { name: 'Mine' }));
    expect(onShowCharacter).toHaveBeenCalledWith(MINE);
  });
});

describe('adding a character', () => {
  it('opens the picker in place, asks for characters without pictures too, and hides the ones shown', async () => {
    routes['/characters/suggest'] = () => reply(200, { suggestions: [{ ...MIDORI, series: [], count: 2, exact: false }, { ...MOMOI, series: [], count: 0, exact: false }] });
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Add character' }));
    expect(screen.queryByRole('button', { name: 'Add character' })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('combobox'));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'mi' } });
    await screen.findAllByRole('option');
    const params = new URL(fetch.mock.calls.at(-1)[0]).searchParams;
    expect(params.get('all')).toBe('1');
    // Midori is on the picture already; Create is offered too, as the last row.
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual([
      'Momoi (才羽桃井)',
      'Create “mi”',
    ]);
  });

  it('adds the picked character: verdict 1 for this file, then shows it and says so', async () => {
    routes['/characters/suggest'] = () => reply(200, { suggestions: [{ ...MOMOI, series: [], count: 0, exact: true }] });
    routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE, MOMOI], own: null });
    open();
    await addViaPicker('momoi', /Momoi/);
    expect(posts()).toEqual([['/characters/fix', { record_id: 11, path: '/pics/a.jpg', character_id: 'd:2', verdict: 1 }]]);
    await waitFor(() => expect(names()).toEqual(['Midori', 'Mine', 'Momoi', 'Add character']));
    expect(setToast).toHaveBeenCalledWith({ message: 'Momoi added', type: 'success' });
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('adds another example of one of the user’s characters and tells how many are missing', async () => {
    routes['/characters/suggest'] = () => reply(200, { suggestions: [{ ...MINE, series: [], count: 3, exact: false }] });
    routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE], own: { id: 's:ab12', name: 'Mine', examples: 3, needed: 5 } });
    render(<Harness items={[image(50, '/pics/x.jpg', [MIDORI])]} />);
    await addViaPicker('mi', /Mine/);
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({
      message: '3 of 5 examples. Add 2 more so VBLIS can find others.',
      type: 'info',
    }));
  });

  it('says that VBLIS looks for more pictures once the examples are enough', async () => {
    routes['/characters/suggest'] = () => reply(200, { suggestions: [{ ...MINE, series: [], count: 3, exact: false }] });
    routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE], own: { id: 's:ab12', name: 'Mine', examples: 5, needed: 5 } });
    render(<Harness items={[image(50, '/pics/x.jpg', [MIDORI])]} />);
    await addViaPicker('mi', /Mine/);
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({
      message: 'VBLIS now looks for more pictures of Mine.',
      type: 'success',
    }));
  });

  it('says plain "added" for an example beyond the needed ones', async () => {
    routes['/characters/suggest'] = () => reply(200, { suggestions: [{ ...MINE, series: [], count: 9, exact: false }] });
    routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE], own: { id: 's:ab12', name: 'Mine', examples: 6, needed: 5 } });
    render(<Harness items={[image(50, '/pics/x.jpg', [MIDORI])]} />);
    await addViaPicker('mi', /Mine/);
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({ message: 'Mine added', type: 'success' }));
  });

  it('toasts in Chinese when the interface is Chinese', async () => {
    await i18n.changeLanguage('zh-CN');
    routes['/characters/suggest'] = () => reply(200, { suggestions: [{ ...MOMOI, series: [], count: 0, exact: true }] });
    routes['/characters/fix'] = () => reply(200, { characters: [MOMOI], own: null });
    render(<Harness items={[C]} />);
    fireEvent.click(screen.getByRole('button', { name: '添加角色' }));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'momoi' } });
    fireEvent.click(await screen.findByRole('option', { name: /才羽桃井/ }));
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({ message: '已添加 才羽桃井', type: 'success' }));
  });

  it('closes the picker with its Cancel button and with Esc, and Esc does not close the view', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Add character' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('combobox')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Add character' }));
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(isOpen()).toBe(true);
    // The next Esc is the view's own.
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(isOpen()).toBe(false);
  });

  it('closes the picker when the view moves to another picture', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Add character' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next picture' }));
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add character' })).toBeTruthy();
  });
});

describe('creating a character', () => {
  const CAYA = { id: 's:cc01', en: null, zh: null, name: 'Kaya', own: true };

  it('creates one for this file with Create "name", shows it, and counts the examples', async () => {
    routes['/characters/own'] = () => reply(200, {
      character: CAYA,
      characters: [MIDORI, MINE, { ...CAYA, source: 'you' }],
      own: { id: 's:cc01', name: 'Kaya', examples: 1, needed: 5 },
    });
    open();
    await addViaPicker('Kaya', /Create/);
    expect(posts()).toEqual([['/characters/own', { name: 'Kaya', record_id: 11, path: '/pics/a.jpg' }]]);
    await waitFor(() => expect(names()).toEqual(['Midori', 'Mine', 'Kaya', 'Add character']));
    expect(setToast).toHaveBeenCalledWith({
      message: '1 of 5 examples. Add 4 more so VBLIS can find others.',
      type: 'info',
    });
  });

  it('says so when the new character already has enough examples', async () => {
    routes['/characters/own'] = () => reply(200, {
      character: CAYA, characters: [{ ...CAYA, source: 'you' }], own: { id: 's:cc01', name: 'Kaya', examples: 5, needed: 5 },
    });
    open({ start: 2 });
    await addViaPicker('Kaya', /Create/);
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({ message: 'VBLIS now looks for more pictures of Kaya.', type: 'success' }));
  });

  it('says "added" when the answer has no example count', async () => {
    routes['/characters/own'] = () => reply(200, { character: CAYA, characters: [{ ...CAYA, source: 'you' }], own: null });
    open({ start: 2 });
    await addViaPicker('Kaya', /Create/);
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({ message: 'Kaya added', type: 'success' }));
  });
});

describe('removing a character', () => {
  it('marks a recognised one as wrong (verdict -1)', async () => {
    routes['/characters/fix'] = () => reply(200, { characters: [MINE], own: null });
    open();
    fireEvent.click(removeButton('Midori'));
    await waitFor(() => expect(posts()).toEqual([['/characters/fix', { record_id: 11, path: '/pics/a.jpg', character_id: 'd:1', verdict: -1 }]]));
    await waitFor(() => expect(names()).toEqual(['Mine', 'Add character']));
    expect(setToast).toHaveBeenCalledWith({ message: 'Not marked as Midori any more', type: 'success' });
  });

  it('forgets one the user added (verdict 0)', async () => {
    routes['/characters/fix'] = () => reply(200, { characters: [MIDORI], own: null });
    open();
    fireEvent.click(removeButton('Mine'));
    await waitFor(() => expect(posts()).toEqual([['/characters/fix', { record_id: 11, path: '/pics/a.jpg', character_id: 's:ab12', verdict: 0 }]]));
    await waitFor(() => expect(names()).toEqual(['Midori', 'Add character']));
  });

  it('also marks one as wrong that the user added and VBLIS recognises itself', async () => {
    routes['/characters/fix'] = ({ verdict }) => reply(200, {
      characters: verdict === 0 ? [MIDORI, { ...MINE, source: 'auto' }] : [MIDORI], own: null,
    });
    open();
    fireEvent.click(removeButton('Mine'));
    await waitFor(() => expect(names()).toEqual(['Midori', 'Add character']));
    expect(posts().map(([, body]) => [body.character_id, body.verdict])).toEqual([['s:ab12', 0], ['s:ab12', -1]]);
    expect(setToast).toHaveBeenCalledTimes(1);
  });

  it('does not close the view or move on the way', async () => {
    routes['/characters/fix'] = () => reply(200, { characters: [MINE], own: null });
    open();
    fireEvent.click(removeButton('Midori'));
    await waitFor(() => expect(setToast).toHaveBeenCalled());
    expect(isOpen()).toBe(true);
    expect(position()).toBe('1 / 3');
  });

  it('disables the buttons of a character while its request runs', async () => {
    const pending = deferred();
    routes['/characters/fix'] = () => pending.promise;
    open();
    fireEvent.click(removeButton('Midori'));
    await waitFor(() => expect(removeButton('Midori').disabled).toBe(true));
    expect(screen.getByRole('button', { name: 'Midori' }).disabled).toBe(true);
    // The other character is free.
    expect(removeButton('Mine').disabled).toBe(false);
    fireEvent.click(removeButton('Midori'));
    expect(posts()).toHaveLength(1);
    await act(async () => { pending.resolve(reply(200, { characters: [MINE], own: null })); });
    await waitFor(() => expect(names()).toEqual(['Mine', 'Add character']));
  });

  it('enables the buttons again after a failure', async () => {
    routes['/characters/fix'] = () => reply(500, { detail: 'boom' });
    open();
    fireEvent.click(removeButton('Midori'));
    await waitFor(() => expect(setToast).toHaveBeenCalled());
    await waitFor(() => expect(removeButton('Midori').disabled).toBe(false));
    expect(names()).toEqual(['Midori', 'Mine', 'Add character']);
  });

  it('sends several changes in a row one at a time and keeps every answer', async () => {
    const first = deferred();
    const second = deferred();
    const answers = [first, second];
    routes['/characters/fix'] = () => answers.shift().promise;
    open();
    fireEvent.click(removeButton('Midori'));
    fireEvent.click(removeButton('Mine'));
    // The second change waits for the first answer, so the second answer already holds both.
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(removeButton('Mine').disabled).toBe(true);
    await act(async () => { first.resolve(reply(200, { characters: [MINE], own: null })); });
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1][1]).toMatchObject({ character_id: 's:ab12', verdict: 0 });
    await act(async () => { second.resolve(reply(200, { characters: [], own: null })); });
    await waitFor(() => expect(names()).toEqual(['Add character']));
    expect(setToast).toHaveBeenCalledTimes(2);
  });
});

describe('errors', () => {
  const failWith = (status, body) => { routes['/characters/fix'] = () => reply(status, body); };
  const removeMidori = async () => {
    open();
    fireEvent.click(removeButton('Midori'));
    await waitFor(() => expect(setToast).toHaveBeenCalledTimes(1));
  };

  it('uses the read-only message for a 409 read_only', async () => {
    failWith(409, { detail: 'read only', code: 'read_only' });
    await removeMidori();
    expect(setToast).toHaveBeenCalledWith({ message: readOnlyMessage(), type: 'error' });
    expect(names()).toEqual(['Midori', 'Mine', 'Add character']);
  });

  it.each([
    ['duplicate_name', 'You already have a character with that name.'],
    ['not_ready', "Finding characters isn't ready yet. Try again in a moment."],
    ['unavailable', "Your characters can't be saved right now. Try again in a moment."],
    ['other_code', "Couldn't change the characters. Try again."],
  ])('has one sentence for a 409 %s', async (code, message) => {
    failWith(409, { detail: 'x', code });
    await removeMidori();
    expect(setToast).toHaveBeenCalledWith({ message, type: 'error' });
  });

  it('has the general sentence for a 404, a 422, a 500 without a body, and a network failure', async () => {
    const general = { message: 'Couldn\'t change the characters. Try again.', type: 'error' };
    for (const status of [404, 422, 500]) {
      setToast.mockClear();
      failWith(status, { detail: 'nope' });
      cleanup();
      await removeMidori();
      expect(setToast).toHaveBeenCalledWith(general);
    }
    setToast.mockClear();
    routes['/characters/fix'] = () => ({ ok: false, status: 502, json: async () => { throw new Error('no json'); } });
    cleanup();
    await removeMidori();
    expect(setToast).toHaveBeenCalledWith(general);
    setToast.mockClear();
    routes['/characters/fix'] = () => { throw new TypeError('network down'); };
    cleanup();
    await removeMidori();
    expect(setToast).toHaveBeenCalledWith(general);
  });

  it('keeps the old list when creating fails with a duplicate name', async () => {
    routes['/characters/own'] = () => reply(409, { detail: 'dup', code: 'duplicate_name' });
    open();
    await addViaPicker('Kaya', /Create/);
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({ message: 'You already have a character with that name.', type: 'error' }));
    expect(names()).toEqual(['Midori', 'Mine', 'Add character']);
  });

  it('keeps the list when the answer carries no list', async () => {
    routes['/characters/fix'] = () => reply(200, { own: null });
    open();
    fireEvent.click(removeButton('Midori'));
    await waitFor(() => expect(setToast).toHaveBeenCalledTimes(1));
    expect(names()).toEqual(['Midori', 'Mine', 'Add character']);
  });
});

describe('the corrected list per file while the view is open', () => {
  it('stays right when moving to the next picture and back', async () => {
    routes['/characters/fix'] = () => reply(200, { characters: [MINE], own: null });
    open();
    fireEvent.click(removeButton('Midori'));
    await waitFor(() => expect(names()).toEqual(['Mine', 'Add character']));
    fireEvent.click(screen.getByRole('button', { name: 'Next picture' }));
    expect(names()).toEqual(['Momoi', 'Add character']);
    fireEvent.click(screen.getByRole('button', { name: 'Previous picture' }));
    expect(names()).toEqual(['Mine', 'Add character']);
  });

  it('is shared by two frames of one video, and not by other files', async () => {
    routes['/characters/fix'] = () => reply(200, { characters: [], own: null });
    render(<Harness items={[FRAME_1, FRAME_2, A]} />);
    fireEvent.click(removeButton('Midori'));
    await waitFor(() => expect(names()).toEqual(['Add character']));
    fireEvent.click(screen.getByRole('button', { name: 'Next picture' }));
    expect(position()).toBe('2 / 3');
    expect(names()).toEqual(['Add character']);
    fireEvent.click(screen.getByRole('button', { name: 'Next picture' }));
    expect(names()).toEqual(['Midori', 'Mine', 'Add character']);
  });

  it('is in the results too: closing and opening the same picture shows the corrected list', async () => {
    routes['/characters/fix'] = () => reply(200, { characters: [MINE], own: null });
    open();
    fireEvent.click(removeButton('Midori'));
    await waitFor(() => expect(names()).toEqual(['Mine', 'Add character']));
    act(() => controls.select(null));
    expect(isOpen()).toBe(false);
    // Opened again from the results, as a click on its card does.
    act(() => controls.select(controls.results.find(item => item.id === A.id)));
    expect(names()).toEqual(['Mine', 'Add character']);
    // The other pictures of the results are untouched.
    expect(controls.results.find(item => item.id === B.id)).toBe(B);
  });

  it('gives all frames of a video the corrected list in the results', async () => {
    routes['/characters/fix'] = () => reply(200, { characters: [], own: null });
    render(<Harness items={[FRAME_1, FRAME_2, A]} />);
    fireEvent.click(removeButton('Midori'));
    await waitFor(() => expect(names()).toEqual(['Add character']));
    act(() => controls.select(null));
    act(() => controls.select(controls.results.find(item => item.id === FRAME_2.id)));
    expect(names()).toEqual(['Add character']);
    expect(controls.results.find(item => item.id === A.id)).toBe(A);
  });

  it('updates the picture a request was for, not the one on screen when the answer comes', async () => {
    const pending = deferred();
    routes['/characters/fix'] = () => pending.promise;
    open();
    fireEvent.click(removeButton('Midori'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'Next picture' }));
    expect(names()).toEqual(['Momoi', 'Add character']);
    // The buttons of the second picture are free while the first picture's request runs.
    expect(removeButton('Momoi').disabled).toBe(false);
    await act(async () => { pending.resolve(reply(200, { characters: [MINE], own: null })); });
    await waitFor(() => expect(setToast).toHaveBeenCalled());
    expect(names()).toEqual(['Momoi', 'Add character']);
    fireEvent.click(screen.getByRole('button', { name: 'Previous picture' }));
    expect(names()).toEqual(['Mine', 'Add character']);
    expect(removeButton('Mine').disabled).toBe(false);
  });

  it('an answer that arrives after the view was closed still reaches the results', async () => {
    const pending = deferred();
    routes['/characters/fix'] = () => pending.promise;
    open();
    fireEvent.click(removeButton('Midori'));
    await waitFor(() => expect(posts()).toHaveLength(1));
    act(() => controls.select(null));
    await act(async () => { pending.resolve(reply(200, { characters: [MINE], own: null })); });
    act(() => controls.select(controls.results.find(item => item.id === A.id)));
    expect(names()).toEqual(['Mine', 'Add character']);
  });
});

describe('"Maybe also" suggestions', () => {
  const MIKU = { id: 'd:3', en: 'Miku', zh: '初音', name: null, own: false };
  const YUZU = { id: 'd:4', en: 'Yuzu', zh: '柚子', name: null, own: false };
  const withMaybe = (item, maybe) => ({ ...item, maybe });
  const maybeButton = (name) => screen.queryByRole('button', { name: `Add ${name}` });
  const maybeNames = () => screen.queryAllByRole('button', { name: /^Add (?!character$)/ }).map(button => button.textContent);

  it('shows the owner the label and a button per suggestion, under the characters', () => {
    open({ items: [withMaybe(A, [MOMOI, MIKU]), B, C] });
    expect(screen.getByText('Maybe also:')).toBeTruthy();
    expect(maybeNames()).toEqual(['Momoi', 'Miku']);
    expect(maybeButton('Momoi').getAttribute('title')).toBe('才羽桃井');
    expect(maybeButton('Momoi').className).toContain('border-dashed');
    expect(maybeButton('Momoi').className).toContain('min-h-10');
    expect(screen.getByRole('button', { name: 'Midori' }).compareDocumentPosition(maybeButton('Momoi')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('shows nothing without suggestions or with an empty list', () => {
    open({ items: [A, withMaybe(B, []), C] });
    expect(screen.queryByText('Maybe also:')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Next picture' }));
    expect(screen.queryByText('Maybe also:')).toBeNull();
  });

  it('shows a viewer and an owner on a read-only replica no suggestions', () => {
    const items = [withMaybe(A, [MOMOI]), B, C];
    const { unmount } = open({ items, owner: false });
    expect(screen.queryByText('Maybe also:')).toBeNull();
    expect(maybeButton('Momoi')).toBeNull();
    expect(names()).toEqual(['Midori', 'Mine']);
    unmount();
    open({ items, readOnly: true });
    expect(screen.queryByText('Maybe also:')).toBeNull();
    expect(maybeButton('Momoi')).toBeNull();
  });

  it('shows nothing while finding characters is off, and on a photo of a place or a thing', () => {
    const { unmount } = open({ items: [withMaybe(A, [MOMOI])], ready: false });
    expect(screen.queryByText('Maybe also:')).toBeNull();
    unmount();
    open({ items: [withMaybe({ ...C, no_character: true }, [MOMOI])] });
    expect(group()).toBeNull();
    expect(screen.queryByText('Maybe also:')).toBeNull();
  });

  it('does not show a suggestion that is on the picture already', () => {
    open({ items: [withMaybe(A, [MIDORI, MOMOI]), B, C] });
    expect(maybeNames()).toEqual(['Momoi']);
    expect(maybeButton('Midori')).toBeNull();
  });

  it('hides the row when every suggestion is on the picture already', () => {
    open({ items: [withMaybe(A, [MIDORI, MINE]), B, C] });
    expect(screen.queryByText('Maybe also:')).toBeNull();
  });

  it('adds the character like the picker: verdict 1, the chip moves up, the answer’s suggestions replace the row', async () => {
    routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE, MOMOI], own: null, maybe: [YUZU] });
    open({ items: [withMaybe(A, [MOMOI, MIKU]), B, C] });
    fireEvent.click(maybeButton('Momoi'));
    await waitFor(() => expect(posts()).toEqual([['/characters/fix', { record_id: 11, path: '/pics/a.jpg', character_id: 'd:2', verdict: 1 }]]));
    await waitFor(() => expect(names()).toEqual(['Midori', 'Mine', 'Momoi', 'Add character', 'Yuzu']));
    expect(maybeNames()).toEqual(['Yuzu']);
    expect(setToast).toHaveBeenCalledWith({ message: 'Momoi added', type: 'success' });
  });

  it('hides the row when the answer has no more suggestions', async () => {
    routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE, MOMOI], own: null, maybe: [] });
    open({ items: [withMaybe(A, [MOMOI, MIKU]), B, C] });
    fireEvent.click(maybeButton('Momoi'));
    await waitFor(() => expect(names()).toEqual(['Midori', 'Mine', 'Momoi', 'Add character']));
    expect(screen.queryByText('Maybe also:')).toBeNull();
    expect(maybeButton('Miku')).toBeNull();
  });

  it('hides the suggestion while it is being added, and brings it back after a failure', async () => {
    const pending = deferred();
    routes['/characters/fix'] = () => pending.promise;
    open({ items: [withMaybe(A, [MOMOI, MIKU]), B, C] });
    fireEvent.click(maybeButton('Momoi'));
    await waitFor(() => expect(maybeNames()).toEqual(['Miku']));
    await act(async () => { pending.resolve(reply(500, { detail: 'boom' })); });
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({ message: "Couldn't change the characters. Try again.", type: 'error' }));
    expect(maybeNames()).toEqual(['Momoi', 'Miku']);
  });

  it('takes the suggestions of the answer to a removal and to a picker addition too', async () => {
    routes['/characters/fix'] = ({ verdict }) => reply(200, {
      characters: verdict === 1 ? [MIDORI, MINE, MOMOI] : [MINE], own: null, maybe: verdict === 1 ? [] : [MIKU],
    });
    routes['/characters/suggest'] = () => reply(200, { suggestions: [{ ...MOMOI, series: [], count: 0, exact: true }] });
    open({ items: [withMaybe(A, [YUZU]), B, C] });
    fireEvent.click(removeButton('Midori'));
    await waitFor(() => expect(maybeNames()).toEqual(['Miku']));
    await addViaPicker('momoi', /Momoi/);
    await waitFor(() => expect(names()).toContain('Momoi'));
    expect(screen.queryByText('Maybe also:')).toBeNull();
  });

  it('keeps the item’s suggestions when the answer has none of its own, minus the ones now shown', async () => {
    routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE, MOMOI], own: null });
    open({ items: [withMaybe(A, [MOMOI, MIKU]), B, C] });
    fireEvent.click(maybeButton('Momoi'));
    await waitFor(() => expect(names()).toContain('Momoi'));
    expect(maybeNames()).toEqual(['Miku']);
  });

  it('names the suggestions in Chinese when the interface is Chinese', async () => {
    await i18n.changeLanguage('zh-CN');
    open({ items: [withMaybe(A, [MOMOI]), B, C] });
    expect(screen.getByText('可能还有：')).toBeTruthy();
    const button = screen.getByRole('button', { name: '添加才羽桃井' });
    expect(button.textContent).toBe('才羽桃井');
    expect(button.getAttribute('title')).toBe('Momoi');
  });

  it('shows the suggestions of the picture on screen when moving to another one', async () => {
    routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE, MOMOI], own: null, maybe: [] });
    open({ items: [withMaybe(A, [MOMOI]), withMaybe(B, [MIKU]), C] });
    expect(maybeNames()).toEqual(['Momoi']);
    fireEvent.click(screen.getByRole('button', { name: 'Next picture' }));
    expect(maybeNames()).toEqual(['Miku']);
    fireEvent.click(screen.getByRole('button', { name: 'Next picture' }));
    expect(screen.queryByText('Maybe also:')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Previous picture' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous picture' }));
    // An answer for the first picture does not touch the second one's row, and the first keeps its own.
    fireEvent.click(maybeButton('Momoi'));
    await waitFor(() => expect(screen.queryByText('Maybe also:')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Next picture' }));
    expect(maybeNames()).toEqual(['Miku']);
    fireEvent.click(screen.getByRole('button', { name: 'Previous picture' }));
    expect(screen.queryByText('Maybe also:')).toBeNull();
  });

  describe('the x on a suggestion', () => {
    const rejectButton = (name) => screen.queryAllByRole('button', { name: `Not this character: ${name}` });
    const FIX_MOMOI = { record_id: 11, path: '/pics/a.jpg', character_id: 'd:2' };
    const lastToast = () => setToast.mock.calls.at(-1)[0];
    const undoToast = async () => {
      await act(async () => { lastToast().action.onClick(); });
    };

    beforeEach(() => {
      routes['/characters/more/dismiss'] = () => reply(200, { dismissed: 1 });
      routes['/characters/more/restore'] = () => reply(200, { restored: 1 });
    });

    it('is next to each suggestion, with the size of the x on a character, and only for the owner', () => {
      const items = [withMaybe(A, [MOMOI, MIKU]), B, C];
      const { unmount } = open({ items });
      expect(rejectButton('Momoi')).toHaveLength(1);
      expect(rejectButton('Miku')).toHaveLength(1);
      expect(rejectButton('Momoi')[0].getAttribute('title')).toBe('Not this character: Momoi');
      expect(rejectButton('Momoi')[0].className).toContain('min-h-10');
      expect(rejectButton('Momoi')[0].className).toContain('min-w-10');
      expect(rejectButton('Momoi')[0].disabled).toBe(false);
      unmount();
      open({ items, owner: false });
      expect(rejectButton('Momoi')).toHaveLength(0);
      cleanup();
      open({ items, readOnly: true });
      expect(rejectButton('Momoi')).toHaveLength(0);
    });

    it('sends verdict -1, drops the chip, shows the answer’s new suggestion and a toast with Undo', async () => {
      routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE], own: null, maybe: [MIKU, YUZU] });
      open({ items: [withMaybe(A, [MOMOI, MIKU]), B, C] });
      fireEvent.click(rejectButton('Momoi')[0]);
      await waitFor(() => expect(posts()).toEqual([['/characters/fix', { ...FIX_MOMOI, verdict: -1 }]]));
      await waitFor(() => expect(maybeNames()).toEqual(['Miku', 'Yuzu']));
      expect(setToast).toHaveBeenCalledTimes(1);
      expect(lastToast()).toEqual({
        message: 'Marked: not Momoi',
        type: 'success',
        action: { label: 'Undo', onClick: expect.any(Function) },
      });
    });

    it('does not dismiss the picture while the answer still has suggestions', async () => {
      routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE], own: null, maybe: [MIKU] });
      open({ items: [withMaybe(A, [MOMOI, MIKU]), B, C] });
      fireEvent.click(rejectButton('Momoi')[0]);
      await waitFor(() => expect(setToast).toHaveBeenCalled());
      expect(posts().map(([route]) => route)).toEqual(['/characters/fix']);
    });

    it('does not dismiss when the answer has no suggestions list at all', async () => {
      routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE], own: null });
      open({ items: [withMaybe(A, [MOMOI]), B, C] });
      fireEvent.click(rejectButton('Momoi')[0]);
      await waitFor(() => expect(setToast).toHaveBeenCalled());
      expect(posts().map(([route]) => route)).toEqual(['/characters/fix']);
    });

    it('dismisses the picture right after the fix when the answer has no suggestions left', async () => {
      routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE], own: null, maybe: [] });
      open({ items: [withMaybe(A, [MOMOI]), B, C] });
      fireEvent.click(rejectButton('Momoi')[0]);
      await waitFor(() => expect(setToast).toHaveBeenCalled());
      expect(posts()).toEqual([
        ['/characters/fix', { ...FIX_MOMOI, verdict: -1 }],
        ['/characters/more/dismiss', { paths: ['/pics/a.jpg'] }],
      ]);
      expect(screen.queryByText('Maybe also:')).toBeNull();
      expect(lastToast().message).toBe('Marked: not Momoi');
    });

    it('keeps the -1 and shows the error when the dismiss fails', async () => {
      routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE], own: null, maybe: [] });
      routes['/characters/more/dismiss'] = () => reply(500, { detail: 'boom' });
      open({ items: [withMaybe(A, [MOMOI]), B, C] });
      fireEvent.click(rejectButton('Momoi')[0]);
      await waitFor(() => expect(setToast).toHaveBeenCalled());
      await waitFor(() => expect(posts()).toHaveLength(2));
      expect(rejectButton('Momoi')).toHaveLength(0);
      expect(setToast).toHaveBeenCalledTimes(1);
      expect(lastToast()).toEqual({ message: "Couldn't change the characters. Try again.", type: 'error' });
      expect(screen.queryByText('Maybe also:')).toBeNull();
      expect(posts()).toHaveLength(2);
    });

    it('shows the error and nothing is dismissed when the fix fails', async () => {
      routes['/characters/fix'] = () => reply(500, { detail: 'boom' });
      open({ items: [withMaybe(A, [MOMOI]), B, C] });
      fireEvent.click(rejectButton('Momoi')[0]);
      await waitFor(() => expect(setToast).toHaveBeenCalled());
      expect(lastToast().type).toBe('error');
      expect(posts().map(([route]) => route)).toEqual(['/characters/fix']);
      await waitFor(() => expect(maybeNames()).toEqual(['Momoi']));
    });

    it('hands the answer’s suggestions to onCharactersChanged as the third argument', async () => {
      controls.changed = vi.fn();
      routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE], own: null, maybe: [MIKU] });
      open({ items: [withMaybe(A, [MOMOI, MIKU]), B, C] });
      fireEvent.click(rejectButton('Momoi')[0]);
      await waitFor(() => expect(controls.changed).toHaveBeenCalledWith('/pics/a.jpg', [MIDORI, MINE], [MIKU]));
    });

    it('passes undefined when the answer has no suggestions list', async () => {
      controls.changed = vi.fn();
      routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE], own: null });
      open({ items: [withMaybe(A, [MOMOI]), B, C] });
      fireEvent.click(rejectButton('Momoi')[0]);
      await waitFor(() => expect(controls.changed).toHaveBeenCalledWith('/pics/a.jpg', [MIDORI, MINE], undefined));
    });

    it('Undo without a dismiss only sends verdict 0, and the suggestion is back', async () => {
      routes['/characters/fix'] = ({ verdict }) => reply(200, {
        characters: [MIDORI, MINE], own: null, maybe: verdict === -1 ? [MIKU] : [MOMOI, MIKU],
      });
      open({ items: [withMaybe(A, [MOMOI, MIKU]), B, C] });
      fireEvent.click(rejectButton('Momoi')[0]);
      await waitFor(() => expect(maybeNames()).toEqual(['Miku']));
      await undoToast();
      await waitFor(() => expect(maybeNames()).toEqual(['Momoi', 'Miku']));
      expect(posts()).toEqual([
        ['/characters/fix', { ...FIX_MOMOI, verdict: -1 }],
        ['/characters/fix', { ...FIX_MOMOI, verdict: 0 }],
      ]);
    });

    it('Undo after the picture was dismissed restores it first, then sends verdict 0', async () => {
      controls.changed = vi.fn();
      routes['/characters/fix'] = ({ verdict }) => reply(200, {
        characters: [MIDORI, MINE], own: null, maybe: verdict === -1 ? [] : [MOMOI],
      });
      open({ items: [withMaybe(A, [MOMOI]), B, C] });
      fireEvent.click(rejectButton('Momoi')[0]);
      await waitFor(() => expect(setToast).toHaveBeenCalled());
      expect(maybeNames()).toEqual([]);
      await undoToast();
      await waitFor(() => expect(maybeNames()).toEqual(['Momoi']));
      expect(posts()).toEqual([
        ['/characters/fix', { ...FIX_MOMOI, verdict: -1 }],
        ['/characters/more/dismiss', { paths: ['/pics/a.jpg'] }],
        ['/characters/more/restore', { paths: ['/pics/a.jpg'] }],
        ['/characters/fix', { ...FIX_MOMOI, verdict: 0 }],
      ]);
      expect(controls.changed).toHaveBeenLastCalledWith('/pics/a.jpg', [MIDORI, MINE], [MOMOI]);
    });

    it('Undo still works for the picture it was made on after moving to another one', async () => {
      routes['/characters/fix'] = ({ verdict }) => reply(200, {
        characters: [MIDORI, MINE], own: null, maybe: verdict === -1 ? [] : [MOMOI],
      });
      open({ items: [withMaybe(A, [MOMOI]), B, C] });
      fireEvent.click(rejectButton('Momoi')[0]);
      await waitFor(() => expect(setToast).toHaveBeenCalled());
      const toast = lastToast();
      fireEvent.click(screen.getByRole('button', { name: 'Next picture' }));
      await act(async () => { toast.action.onClick(); });
      await waitFor(() => expect(posts()).toHaveLength(4));
      expect(posts().slice(2)).toEqual([
        ['/characters/more/restore', { paths: ['/pics/a.jpg'] }],
        ['/characters/fix', { ...FIX_MOMOI, verdict: 0 }],
      ]);
      fireEvent.click(screen.getByRole('button', { name: 'Previous picture' }));
      expect(maybeNames()).toEqual(['Momoi']);
    });

    it('shows the error and sends no verdict 0 when the restore fails', async () => {
      routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE], own: null, maybe: [] });
      routes['/characters/more/restore'] = () => reply(500, { detail: 'boom' });
      open({ items: [withMaybe(A, [MOMOI]), B, C] });
      fireEvent.click(rejectButton('Momoi')[0]);
      await waitFor(() => expect(setToast).toHaveBeenCalled());
      await undoToast();
      await waitFor(() => expect(setToast).toHaveBeenCalledTimes(2));
      expect(lastToast()).toEqual({ message: "Couldn't change the characters. Try again.", type: 'error' });
      expect(posts().map(([route]) => route)).toEqual([
        '/characters/fix', '/characters/more/dismiss', '/characters/more/restore',
      ]);
    });

    it('is named and worded in Chinese', async () => {
      await i18n.changeLanguage('zh-CN');
      routes['/characters/fix'] = () => reply(200, { characters: [MIDORI, MINE], own: null, maybe: [MIKU] });
      open({ items: [withMaybe(A, [MOMOI, MIKU]), B, C] });
      fireEvent.click(screen.getByRole('button', { name: '不是这个角色：才羽桃井' }));
      await waitFor(() => expect(setToast).toHaveBeenCalled());
      expect(lastToast()).toMatchObject({ message: '已标记：不是 才羽桃井', action: { label: '撤销' } });
    });
  });
});

describe('keys, swipes and clicks', () => {
  it('keeps the arrow keys working for the pictures', () => {
    open();
    fireEvent.keyDown(document.body, { key: 'ArrowRight' });
    expect(position()).toBe('2 / 3');
    fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
    expect(position()).toBe('1 / 3');
  });

  it('does not navigate while the user types in the picker', () => {
    open({ start: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Add character' }));
    const input = screen.getByRole('combobox');
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(position()).toBe('2 / 3');
  });

  it('does not close the view when the line is clicked, or the picker', async () => {
    routes['/characters/suggest'] = () => reply(200, { suggestions: [{ ...MOMOI, series: [], count: 1, exact: false }] });
    const { container } = open();
    fireEvent.click(group());
    fireEvent.click(screen.getByRole('button', { name: 'Midori' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add character' }));
    fireEvent.click(screen.getByRole('combobox'));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'mo' } });
    fireEvent.click(await screen.findByRole('listbox'));
    expect(isOpen()).toBe(true);
    // The backdrop still closes it.
    fireEvent.click(container.firstChild);
    expect(isOpen()).toBe(false);
  });

  it('still swipes when the swipe starts on the line', () => {
    open();
    const chip = screen.getByRole('button', { name: 'Midori' });
    fireEvent.pointerDown(chip, { pointerType: 'touch', pointerId: 1, clientX: 250, clientY: 100 });
    fireEvent.pointerUp(chip, { pointerType: 'touch', pointerId: 1, clientX: 100, clientY: 100 });
    expect(position()).toBe('2 / 3');
  });

  it('swallows the click that follows a swipe ending on a character', () => {
    open();
    const chip = screen.getByRole('button', { name: 'Midori' });
    fireEvent.pointerDown(chip, { pointerType: 'touch', pointerId: 1, clientX: 250, clientY: 100 });
    fireEvent.pointerUp(chip, { pointerType: 'touch', pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.click(screen.getByRole('button', { name: 'Add character' }));
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(onShowCharacter).not.toHaveBeenCalled();
  });
});
