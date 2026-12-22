import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetBackToCloseForTests } from '../../hooks/useBackToClose';
import { resetEscapeKeyForTests } from '../../hooks/useEscapeKey';
import {
  deferred, failure, installPeopleBackend, makeFace, makeFaces, makePerson, renderPeopleWindow,
} from '../../test/peopleWindowFixtures';

// The page of one person: the grid and its tabs, every change (shown at once, put back on a refusal, undone), merge,
// delete, rename and paging.

const anna = () => makePerson('p:a', 'Anna', [
  makeFace('a1', 'you'), makeFace('a2', 'auto'), makeFace('a3', 'auto'), makeFace('a4', 'maybe'),
]);
const ben = () => makePerson('p:b', 'Ben', makeFaces('b', 2));

let backend;
let spies;
let observers;

beforeEach(() => {
  localStorage.clear();
  backend = installPeopleBackend({ people: [anna(), ben()] });
  observers = [];
});

afterEach(() => {
  cleanup();
  resetEscapeKeyForTests();
  resetBackToCloseForTests();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const dialog = () => screen.getByRole('dialog', { name: 'People' });
const inDialog = () => within(dialog());
const press = (key = 'Escape') => fireEvent.keyDown(document.activeElement ?? document.body, { key });
const open = async (id = 'p:a') => {
  spies = renderPeopleWindow({ startPersonId: id });
  await inDialog().findByRole('button', { name: /^Open photo 1 of/ });
  await inDialog().findByRole('tab', { name: /Confirmed by you/ });
};
// The faces on screen, by id
const shown = () => [...dialog().querySelectorAll('ul[aria-label="Faces"] img')]
  .map((img) => decodeURIComponent(/faces\/([^/]+)\/crop/.exec(img.getAttribute('src'))[1]));
const tabs = () => inDialog().getAllByRole('tab', { name: /^(All|Confirmed|Found|Maybe)/ }).map((tab) => tab.textContent);
const tab = (name) => fireEvent.click(inDialog().getByRole('tab', { name }));
const menuItem = async (number, name) => {
  fireEvent.click(inDialog().getByRole('button', { name: `Actions for face ${number}` }));
  fireEvent.click(await screen.findByRole('menuitem', { name }));
};
const body = (path) => backend.of('POST', path).at(-1)?.body;
const toastIs = (message) => waitFor(() => expect(spies.toast()?.message).toBe(message));

describe('a person', () => {
  it('shows the faces in tabs by who says so, with counts', async () => {
    await open();
    expect(inDialog().getByRole('heading', { name: 'Anna' })).toBeTruthy();
    expect(inDialog().getByText('3 photos')).toBeTruthy();
    expect(tabs()).toEqual(['All3', 'Confirmed by you1', 'Found by VBLIS2', 'Maybe1']);
    expect(shown()).toEqual(['a1', 'a2', 'a3']);
    tab(/Maybe/);
    await waitFor(() => expect(shown()).toEqual(['a4']));
    tab(/Confirmed/);
    await waitFor(() => expect(shown()).toEqual(['a1']));
  });

  it('moves between the tabs with the arrow keys', async () => {
    await open();
    const all = inDialog().getByRole('tab', { name: /^All/ });
    all.focus();
    fireEvent.keyDown(all, { key: 'ArrowLeft' });
    expect(inDialog().getByRole('tab', { name: /Maybe/ }).getAttribute('aria-selected')).toBe('true');
    await waitFor(() => expect(shown()).toEqual(['a4']));
  });

  it('opens a photo full size with the photos of the other faces', async () => {
    await open();
    fireEvent.click(inDialog().getByRole('button', { name: 'Open photo 2 of Anna, found by VBLIS' }));
    const [picture, siblings] = spies.onOpenPicture.mock.calls[0];
    expect(picture.path).toBe('/pictures/a2.jpg');
    expect(siblings.map((entry) => entry.path)).toEqual(['/pictures/a1.jpg', '/pictures/a2.jpg', '/pictures/a3.jpg']);
    expect(siblings).toContain(picture);
  });

  it('closes the menu of a face with Esc, and not the page', async () => {
    await open();
    const button = inDialog().getByRole('button', { name: 'Actions for face 1' });
    fireEvent.click(button);
    const items = await screen.findAllByRole('menuitem');
    // Confirmed and the cover already: no Yes, no Use as cover
    expect(items.map((item) => item.textContent)).toEqual(['This is not Anna', 'Hide this face']);
    await waitFor(() => expect(document.activeElement).toBe(items[0]));
    press('ArrowDown');
    expect(document.activeElement).toBe(items[1]);
    press();
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(inDialog().getByRole('heading', { name: 'Anna' })).toBeTruthy();
    expect(spies.onClose).not.toHaveBeenCalled();
  });

  it('takes a face away at once, and Undo brings it back', async () => {
    await open();
    const later = deferred();
    backend.on('POST /people/refuse', () => later.promise);
    await menuItem(2, 'This is not Anna');
    expect(shown()).toEqual(['a1', 'a3']);
    expect(tabs()).toEqual(['All2', 'Confirmed by you1', 'Found by VBLIS1', 'Maybe1']);
    expect(body('/people/refuse')).toEqual({ face_ids: ['a2'], person_id: 'p:a' });
    expect(spies.onChanged).not.toHaveBeenCalled();

    delete backend.handlers['POST /people/refuse'];
    // The server's own answer to the same request, so that it really happens there
    await act(async () => later.resolve(await backend.fetch('http://127.0.0.1:8000/people/refuse', {
      method: 'POST', body: JSON.stringify({ face_ids: ['a2'], person_id: 'p:a' }),
    })));
    await toastIs('1 face removed from Anna');
    expect(spies.toast().action.label).toBe('Undo');
    expect(spies.onChanged).toHaveBeenCalledTimes(1);

    await act(async () => spies.undo());
    await waitFor(() => expect(shown()).toEqual(['a1', 'a2', 'a3']));
    expect(spies.toast().message).toBe('Undone');
    expect(spies.onChanged).toHaveBeenCalledTimes(2);
    expect(tabs()[0]).toBe('All3');
  });

  it('puts the face back when the server refuses', async () => {
    await open();
    backend.on('POST /people/hide', () => failure(503, 'unavailable'));
    await menuItem(2, 'Hide this face');
    await toastIs('Your people can\'t be saved right now. Try again in a moment.');
    expect(spies.toast().type).toBe('error');
    await waitFor(() => expect(shown()).toEqual(['a1', 'a2', 'a3']));
    expect(spies.onChanged).not.toHaveBeenCalled();
  });

  it('says so when it is too late to undo', async () => {
    await open();
    await menuItem(2, 'Hide this face');
    await toastIs('1 face hidden');
    backend.on('POST /people/undo', () => failure(409, 'changed'));
    await act(async () => spies.undo());
    expect(spies.toast()).toEqual({ message: 'This can\'t be undone any more.', type: 'error' });
  });

  it('still undoes after the window was closed', async () => {
    await open();
    await menuItem(2, 'Hide this face');
    await toastIs('1 face hidden');
    fireEvent.click(inDialog().getByRole('button', { name: 'Close' }));
    await act(async () => spies.undo());
    expect(backend.row('p:a').auto).toBe(2);
    expect(spies.toast().message).toBe('Undone');
    expect(spies.onChanged).toHaveBeenCalledTimes(2);
  });

  it('confirms a face that VBLIS found, which stays in All as confirmed', async () => {
    await open();
    await menuItem(2, 'Yes, this is Anna');
    expect(shown()).toEqual(['a1', 'a2', 'a3']);
    expect(tabs()).toEqual(['All3', 'Confirmed by you2', 'Found by VBLIS1', 'Maybe1']);
    expect(body('/people/assign')).toEqual({ face_ids: ['a2'], person_id: 'p:a' });
    await toastIs('1 face confirmed as Anna');
    fireEvent.click(inDialog().getByRole('button', { name: 'Actions for face 2' }));
    expect(screen.queryByRole('menuitem', { name: 'Yes, this is Anna' })).toBeNull();
  });

  it('answers a maybe with yes or no on the face itself', async () => {
    backend.people[0].faces.push(makeFace('a5', 'maybe'));
    await open();
    tab(/Maybe/);
    await waitFor(() => expect(shown()).toEqual(['a4', 'a5']));
    fireEvent.click(inDialog().getByRole('button', { name: 'Yes, face 1 is Anna' }));
    expect(shown()).toEqual(['a5']);
    await toastIs('1 face confirmed as Anna');
    fireEvent.click(await inDialog().findByRole('button', { name: 'No, face 1 is not Anna' }));
    expect(await inDialog().findByText('Nothing to check right now.')).toBeTruthy();
    expect(body('/people/refuse')).toEqual({ face_ids: ['a5'], person_id: 'p:a' });
  });

  it('changes several faces at once from the footer', async () => {
    await open();
    for (const number of [1, 2, 3]) fireEvent.click(inDialog().getByRole('button', { name: `Choose face ${number}` }));
    const footer = () => within(inDialog().getByRole('group', { name: 'Chosen faces' }));
    expect(footer().getByText('3 faces chosen')).toBeTruthy();
    // Yes is only for the faces that are not confirmed yet
    fireEvent.click(footer().getByRole('button', { name: 'Yes, this is Anna' }));
    await toastIs('2 faces confirmed as Anna');
    expect(body('/people/assign').face_ids).toEqual(['a2', 'a3']);
    expect(inDialog().queryByRole('group', { name: 'Chosen faces' })).toBeNull();

    fireEvent.click(inDialog().getByRole('button', { name: 'Choose face 1' }));
    fireEvent.click(inDialog().getByRole('button', { name: 'Choose face 3' }));
    fireEvent.click(footer().getByRole('button', { name: 'This is not Anna' }));
    expect(shown()).toEqual(['a2']);
    await toastIs('2 faces removed from Anna');
    fireEvent.click(inDialog().getByRole('button', { name: 'Choose face 1' }));
    fireEvent.click(footer().getByRole('button', { name: 'Hide' }));
    await toastIs('1 face hidden');
    expect(body('/people/hide')).toEqual({ face_ids: ['a2'] });
  });

  it('chooses the cover', async () => {
    await open();
    await menuItem(2, 'Use as cover');
    expect(inDialog().getByText('Cover')).toBeTruthy();
    expect(body('/people/p%3Aa/cover')).toEqual({ face_id: 'a2' });
    await toastIs('Cover changed');
    expect(backend.row('p:a').cover).toBe('a2');
  });
});

describe('renaming', () => {
  const rename = (text) => {
    fireEvent.click(inDialog().getByRole('button', { name: 'Rename' }));
    fireEvent.change(inDialog().getByRole('textbox', { name: 'Name' }), { target: { value: text } });
    fireEvent.click(inDialog().getByRole('button', { name: 'Save' }));
  };

  it('changes the name at once', async () => {
    await open();
    rename('  Anne ');
    expect(inDialog().getByRole('heading', { name: 'Anne' })).toBeTruthy();
    await toastIs('Renamed to Anne');
    expect(body('/people/p%3Aa/rename')).toEqual({ name: 'Anne' });
  });

  it('leaves the field with Esc without closing anything', async () => {
    await open();
    fireEvent.click(inDialog().getByRole('button', { name: 'Rename' }));
    press();
    expect(inDialog().queryByRole('textbox', { name: 'Name' })).toBeNull();
    expect(inDialog().getByRole('heading', { name: 'Anna' })).toBeTruthy();
    expect(document.activeElement).toBe(inDialog().getByRole('button', { name: 'Rename' }));
    expect(backend.posts()).toEqual([]);
  });

  it('offers to merge when the name exists', async () => {
    await open();
    rename('ben');
    const question = await inDialog().findByRole('alertdialog', { name: 'You already have a person called Ben' });
    expect(inDialog().getByRole('heading', { name: 'Anna' })).toBeTruthy();
    expect(within(question).getByText(/the name “Ben” stays/)).toBeTruthy();
    fireEvent.click(within(question).getByRole('button', { name: 'Merge them' }));
    await toastIs('Anna merged into Ben');
    expect(body('/people/p%3Aa/merge')).toEqual({ into: 'p:b' });
    expect(await inDialog().findByRole('heading', { name: 'Ben' })).toBeTruthy();
    await waitFor(() => expect(shown()).toEqual(['b-0', 'b-1', 'a1', 'a2', 'a3']));
  });
});

describe('merging and deleting', () => {
  const choose = async (name) => {
    fireEvent.click(inDialog().getByRole('button', { name: 'Merge with…' }));
    const found = await inDialog().findByRole('list', { name: 'People to merge with' });
    fireEvent.click(await within(found).findByRole('button', { name: new RegExp(`^${name}`) }));
    return inDialog().getByRole('alertdialog');
  };

  it('searches the other person and says which name stays', async () => {
    await open();
    fireEvent.click(inDialog().getByRole('button', { name: 'Merge with…' }));
    fireEvent.change(inDialog().getByRole('textbox', { name: 'Find a person' }), { target: { value: 'be' } });
    await waitFor(() => expect(backend.of('GET', '/people/suggest').at(-1)?.query.q).toBe('be'));
    press();
    expect(inDialog().queryByRole('dialog')).toBeNull();

    const question = await choose('Ben');
    expect(within(question).getByText('Every face of Ben moves to Anna. The name “Anna” stays.')).toBeTruthy();
    fireEvent.click(within(question).getByRole('radio', { name: 'Ben' }));
    expect(within(question).getByText('Every face of Anna moves to Ben. The name “Ben” stays.')).toBeTruthy();
    fireEvent.click(within(question).getByRole('button', { name: 'Merge' }));
    expect(await inDialog().findByRole('heading', { name: 'Ben' })).toBeTruthy();
    expect(body('/people/p%3Aa/merge')).toEqual({ into: 'p:b' });
  });

  it('merges the other person into this one, and Undo brings both back', async () => {
    await open();
    const question = await choose('Ben');
    fireEvent.click(within(question).getByRole('button', { name: 'Merge' }));
    await toastIs('Ben merged into Anna');
    expect(body('/people/p%3Ab/merge')).toEqual({ into: 'p:a' });
    await waitFor(() => expect(shown()).toHaveLength(5));
    await act(async () => spies.undo());
    await waitFor(() => expect(shown()).toEqual(['a1', 'a2', 'a3']));
    expect(backend.people.map((person) => person.name)).toEqual(['Anna', 'Ben']);
  });

  it('comes back to the person when a merge is refused', async () => {
    await open();
    backend.on('POST /people/p%3Aa/merge', () => failure(500, null, 'It broke.'));
    const question = await choose('Ben');
    fireEvent.click(within(question).getByRole('radio', { name: 'Ben' }));
    fireEvent.click(within(question).getByRole('button', { name: 'Merge' }));
    await toastIs('It broke.');
    expect(await inDialog().findByRole('heading', { name: 'Anna' })).toBeTruthy();
  });

  it('keeps the focus in the search field, and the steps of Esc, in StrictMode', async () => {
    spies = renderPeopleWindow({ startPersonId: 'p:a', strict: true });
    const button = await inDialog().findByRole('button', { name: 'Merge with…' });
    button.focus();
    fireEvent.click(button);
    expect(document.activeElement).toBe(inDialog().getByRole('textbox', { name: 'Find a person' }));
    press();
    expect(inDialog().queryByRole('textbox', { name: 'Find a person' })).toBeNull();
    expect(document.activeElement).toBe(button);
    press();
    expect(await inDialog().findByRole('button', { name: /^Ben/ })).toBeTruthy();
    press();
    expect(spies.onClose).toHaveBeenCalledTimes(1);
  });

  it('deletes after a yes, goes back to the list, and Undo brings the person back', async () => {
    await open();
    const button = inDialog().getByRole('button', { name: 'Delete person' });
    button.focus();
    fireEvent.click(button);
    const question = inDialog().getByRole('alertdialog', { name: 'Delete Anna?' });
    expect(within(question).getByText('Their faces become unnamed again. Your photos stay.')).toBeTruthy();
    press();
    expect(inDialog().queryByRole('alertdialog')).toBeNull();
    expect(document.activeElement).toBe(button);
    expect(backend.posts()).toEqual([]);

    fireEvent.click(inDialog().getByRole('button', { name: 'Delete person' }));
    fireEvent.click(within(inDialog().getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    expect(inDialog().queryByRole('button', { name: /^Anna/ })).toBeNull();
    expect(inDialog().getByRole('button', { name: /^Ben/ })).toBeTruthy();
    await toastIs('Anna deleted');
    await act(async () => spies.undo());
    expect(await inDialog().findByRole('button', { name: /^Anna/ })).toBeTruthy();
  });

  it('opens the person again when the delete is refused', async () => {
    await open();
    backend.on('POST /people/p%3Aa/delete', () => failure(503, 'unavailable'));
    fireEvent.click(inDialog().getByRole('button', { name: 'Delete person' }));
    fireEvent.click(within(inDialog().getByRole('alertdialog')).getByRole('button', { name: 'Delete' }));
    expect(await inDialog().findByRole('heading', { name: 'Anna' })).toBeTruthy();
    expect(spies.toast().type).toBe('error');
  });

  it('says so when the person is not there', async () => {
    spies = renderPeopleWindow({ startPersonId: 'p:gone' });
    expect(await inDialog().findByText('This person isn\'t there any more.')).toBeTruthy();
    expect(inDialog().queryByRole('button', { name: 'Delete person' })).toBeNull();
  });
});

describe('a person with many faces', () => {
  beforeEach(() => {
    backend.people = [makePerson('p:a', 'Anna', makeFaces('a', 130))];
  });

  const offsets = () => backend.of('GET', '/people/p%3Aa/faces').map((call) => Number(call.query.offset));

  it('loads 60 at a time as the end comes near, and keeps as many after a change', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }

      observe() {}

      disconnect() { this.callback = () => {}; }
    });
    const nearEnd = () => act(async () => {
      for (const observer of [...observers]) observer.callback([{ isIntersecting: true }]);
    });
    await open();
    expect(shown()).toHaveLength(60);
    await nearEnd();
    await waitFor(() => expect(shown()).toHaveLength(120));
    expect(offsets()).toEqual([0, 60]);
    await menuItem(2, 'Hide this face');
    await toastIs('1 face hidden');
    await waitFor(() => expect(offsets()).toEqual([0, 60, 0, 60]));
    await waitFor(() => expect(shown()).toHaveLength(120));
    expect(tabs()[0]).toBe('All129');
  });

  it('has a button where the page can not watch the end, and tries again after a failure', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    await open();
    fireEvent.click(inDialog().getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(shown()).toHaveLength(120));
    backend.on('GET /people/p%3Aa/faces', () => failure(500, null, 'It broke.'));
    fireEvent.click(inDialog().getByRole('button', { name: 'Load more' }));
    const retry = await inDialog().findByRole('button', { name: 'Retry' });
    delete backend.handlers['GET /people/p%3Aa/faces'];
    fireEvent.click(retry);
    await waitFor(() => expect(shown()).toHaveLength(130));
  });
});
