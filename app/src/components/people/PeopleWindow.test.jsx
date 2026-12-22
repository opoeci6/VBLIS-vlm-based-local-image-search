import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18n from '../../i18n';
import { resetBackToCloseForTests } from '../../hooks/useBackToClose';
import { resetEscapeKeyForTests } from '../../hooks/useEscapeKey';
import {
  VIEWER, deferred, failure, installPeopleBackend, makeFaces, makePerson, makeStatus, renderPeopleWindow,
} from '../../test/peopleWindowFixtures';
import { PeopleEmpty } from './PeopleListSection';
import { PeopleWindow } from './PeopleWindow';

// The window itself: the list of people (search, sort, choosing, empty states), the steps of Esc, both languages.

const ALICE = () => makePerson('p:a', 'Ãlice', makeFaces('a', 2));
const BOB = () => makePerson('p:b', 'Bob', makeFaces('b', 5));
const CARL = () => makePerson('p:c', 'carl', makeFaces('c', 3));

let backend;

beforeEach(() => {
  localStorage.clear();
  backend = installPeopleBackend({ people: [ALICE(), BOB(), CARL()] });
});

afterEach(() => {
  cleanup();
  resetEscapeKeyForTests();
  resetBackToCloseForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const dialog = () => screen.getByRole('dialog', { name: 'People' });
const inDialog = () => within(dialog());
const press = () => fireEvent.keyDown(document.body, { key: 'Escape' });
const loaded = () => inDialog().findByRole('button', { name: /^Bob/ });
const names = () => inDialog().getAllByRole('button')
  .map((button) => button.textContent)
  .filter((text) => / ?\d+ photos?$/.test(text))
  .map((text) => text.replace(/\d+ photos?$/, ''));
const search = (text) => fireEvent.change(inDialog().getByRole('textbox', { name: 'Find a person' }), { target: { value: text } });

describe('PeopleWindow', () => {
  it('has nothing while it is closed', () => {
    const { container } = render(<PeopleWindow onClose={vi.fn()} />);
    expect(container.textContent).toBe('');
    expect(backend.calls).toEqual([]);
  });

  it('lists the people with their cover face and number of photos, the most photos first', async () => {
    renderPeopleWindow();
    await loaded();
    expect(names()).toEqual(['Bob', 'carl', 'Ãlice']);
    const card = inDialog().getByRole('button', { name: /^Bob/ });
    expect(card.textContent).toBe('Bob5 photos');
    const picture = card.parentElement.querySelector('img');
    expect(picture.getAttribute('src')).toBe('http://127.0.0.1:8000/people/faces/b-0/crop?size=224');
    expect(picture.getAttribute('loading')).toBe('lazy');
  });

  it('shows a placeholder when the cover does not load', async () => {
    renderPeopleWindow();
    const card = (await loaded()).parentElement;
    fireEvent.error(card.querySelector('img'));
    expect(within(card).getByTestId('face-no-picture')).toBeTruthy();
  });

  it('searches by name without caring about case and accents', async () => {
    renderPeopleWindow();
    await loaded();
    search('ALI');
    expect(names()).toEqual(['Ãlice']);
    search('zed');
    expect(inDialog().getByText('Nobody is called “zed”.')).toBeTruthy();
    fireEvent.click(inDialog().getByRole('button', { name: 'Clear search' }));
    expect(names()).toHaveLength(3);
  });

  it('sorts by name, and remembers the sort', async () => {
    const first = renderPeopleWindow();
    await loaded();
    fireEvent.click(inDialog().getByRole('button', { name: /Sort/ }));
    fireEvent.click(screen.getByRole('option', { name: 'Name, A to Z' }));
    expect(names()).toEqual(['Ãlice', 'Bob', 'carl']);
    first.unmount();
    renderPeopleWindow();
    await loaded();
    expect(names()).toEqual(['Ãlice', 'Bob', 'carl']);
  });

  it('shows the photos of the chosen people', async () => {
    const spies = renderPeopleWindow();
    await loaded();
    expect(inDialog().queryByRole('button', { name: 'Show photos' })).toBeNull();
    fireEvent.click(inDialog().getByRole('button', { name: 'Choose Bob' }));
    fireEvent.click(inDialog().getByRole('button', { name: 'Choose carl' }));
    expect(inDialog().getByText('together in one photo')).toBeTruthy();
    fireEvent.click(inDialog().getByRole('button', { name: 'Show photos' }));
    expect(spies.onShowPeople).toHaveBeenCalledTimes(1);
    expect(spies.onShowPeople.mock.calls[0][0].map((person) => person.id)).toEqual(['p:b', 'p:c']);
    fireEvent.click(inDialog().getByRole('button', { name: 'Remove Bob' }));
    fireEvent.click(inDialog().getByRole('button', { name: 'Clear' }));
    expect(inDialog().queryByRole('button', { name: 'Show photos' })).toBeNull();
  });

  it('allows ten people at most', async () => {
    backend.people = Array.from({ length: 11 }, (_, index) => makePerson(`p:${index}`, `Person ${index}`, makeFaces(`f${index}`, 1)));
    renderPeopleWindow();
    await inDialog().findByRole('button', { name: 'Choose Person 0' });
    for (let index = 0; index < 10; index += 1) fireEvent.click(inDialog().getByRole('button', { name: `Choose Person ${index}` }));
    expect(inDialog().getByText('You can choose up to 10 people.')).toBeTruthy();
    expect(inDialog().getByRole('button', { name: 'Choose Person 10' }).disabled).toBe(true);
    expect(inDialog().getByRole('button', { name: 'Choose Person 0' }).disabled).toBe(false);
  });

  it('falls back to People when it is opened on a section there is not', async () => {
    renderPeopleWindow({ startSection: 'nowhere' });
    await loaded();
    expect(inDialog().getByRole('tab', { name: /^People/ }).getAttribute('aria-selected')).toBe('true');
  });

  it('says so when the list can not be loaded, and tries again', async () => {
    backend.on('GET /people/list', () => failure(409, 'not_ready'));
    renderPeopleWindow();
    expect(await inDialog().findByText('People in photos isn\'t ready yet. Try again in a moment.')).toBeTruthy();
    delete backend.handlers['GET /people/list'];
    fireEvent.click(inDialog().getByRole('button', { name: 'Retry' }));
    expect(await loaded()).toBeTruthy();
  });

  it('closes with Esc and the close button', async () => {
    const spies = renderPeopleWindow();
    await loaded();
    press();
    expect(spies.onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'reopen' }));
    await loaded();
    fireEvent.click(inDialog().getByRole('button', { name: 'Close' }));
    expect(spies.onClose).toHaveBeenCalledTimes(2);
  });

  it('steps back from a person to the list, with the arrow and with Esc', async () => {
    const spies = renderPeopleWindow();
    fireEvent.click(await loaded());
    fireEvent.click(await inDialog().findByRole('button', { name: 'Back to People' }));
    fireEvent.click(await loaded());
    await inDialog().findByRole('button', { name: 'Back to People' });
    press();
    expect(await loaded()).toBeTruthy();
    expect(spies.onClose).not.toHaveBeenCalled();
    press();
    expect(spies.onClose).toHaveBeenCalledTimes(1);
  });

  it('can be opened on a person, and Esc still goes to the list first', async () => {
    const spies = renderPeopleWindow({ startPersonId: 'p:c' });
    expect(await inDialog().findByRole('heading', { name: 'carl' })).toBeTruthy();
    press();
    expect(await loaded()).toBeTruthy();
    expect(spies.onClose).not.toHaveBeenCalled();
  });

  it('gives a viewer the list and the faces only, without editing', async () => {
    backend.viewer = true;
    const spies = renderPeopleWindow({ session: VIEWER });
    fireEvent.click(await loaded());
    await inDialog().findByRole('button', { name: 'Open photo 1 of Bob' });
    expect(inDialog().queryAllByRole('tab', { name: /Confirmed/ })).toEqual([]);
    for (const name of [/Rename/, /Merge/, /Delete/, /Actions for/, /Choose face/]) {
      expect(inDialog().queryByRole('button', { name })).toBeNull();
    }
    expect(inDialog().queryByTestId('face-source-you')).toBeNull();
    fireEvent.click(inDialog().getByRole('button', { name: 'Show photos' }));
    expect(spies.onShowPeople).toHaveBeenCalledWith([expect.objectContaining({ id: 'p:b' })]);
    expect(backend.of('GET', '/people/status')).toEqual([]);
  });

  it('treats a read-only copy like a viewer', async () => {
    renderPeopleWindow({ readOnly: true });
    fireEvent.click(await loaded());
    await inDialog().findByRole('button', { name: 'Open photo 1 of Bob' });
    expect(inDialog().queryByRole('button', { name: /Rename|Merge|Delete/ })).toBeNull();
  });

  it('renders in Chinese', async () => {
    await act(() => i18n.changeLanguage('zh-CN'));
    renderPeopleWindow();
    const window = within(await screen.findByRole('dialog', { name: '人物' }));
    fireEvent.click(await window.findByRole('button', { name: /^Bob/ }));
    expect(await window.findByRole('tab', { name: /你已确认/ })).toBeTruthy();
    expect(window.getByRole('button', { name: '删除人物' })).toBeTruthy();
    expect(window.getByText('5 张照片')).toBeTruthy();
    expect(window.getByRole('button', { name: '打开 Bob 的第 1 张照片，你已确认' })).toBeTruthy();
  });
});

describe('PeopleWindow without anyone named', () => {
  const open = async (over, groups = 0) => {
    backend = installPeopleBackend({ status: makeStatus(over), groups });
    renderPeopleWindow();
    await inDialog().findByText('No people yet');
  };
  const scan = (over) => ({ total: 0, done: 0, failed: 0, pending: 0, state: 'idle', reachable: true, ...over });

  it('points to the unnamed faces', async () => {
    await open({ faces: 20 }, 3);
    expect(await inDialog().findByText(/put faces that look alike together/)).toBeTruthy();
  });

  it('says that faces are still being searched, and looks again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await open({ scan: scan({ state: 'running', total: 1200, done: 40, pending: 1160 }) });
    expect(await inDialog().findByText(/still looking for faces/)).toBeTruthy();
    expect(inDialog().getByText('40 of 1,200 photos looked through')).toBeTruthy();
    backend.people = [BOB()];
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(await loaded()).toBeTruthy();
  });

  it('says that the search is paused', async () => {
    await open({ scan: scan({ state: 'paused', pending: 5 }) });
    expect(await inDialog().findByText(/Finding faces is paused/)).toBeTruthy();
  });

  it('says that no faces were found', async () => {
    await open({ faces: 0 });
    expect(await inDialog().findByText('No faces were found in your photos.')).toBeTruthy();
  });

  it('says that there is no one to name yet', async () => {
    await open({ faces: 1 });
    expect(await inDialog().findByText(/There is no one to name yet/)).toBeTruthy();
  });

  it('tells a viewer only that nobody is named', async () => {
    backend = installPeopleBackend({ viewer: true });
    renderPeopleWindow({ session: VIEWER });
    expect(await inDialog().findByText('Nobody has been named yet.')).toBeTruthy();
  });

  it('has a button to the unnamed faces where that section can be opened', () => {
    const onName = vi.fn();
    render(<PeopleEmpty canEdit status={makeStatus()} groups={2} onName={onName} />);
    fireEvent.click(screen.getByRole('button', { name: 'Name the people' }));
    expect(onName).toHaveBeenCalledTimes(1);
  });
});

describe('PeopleWindow while loading', () => {
  it('shows that it is loading', async () => {
    const later = deferred();
    backend.on('GET /people/list', () => later.promise);
    renderPeopleWindow();
    expect(inDialog().getByText('Loading people')).toBeTruthy();
    await act(async () => later.resolve(failure(500, null, 'broken')));
    await waitFor(() => expect(inDialog().getByRole('button', { name: 'Retry' })).toBeTruthy());
  });
});
