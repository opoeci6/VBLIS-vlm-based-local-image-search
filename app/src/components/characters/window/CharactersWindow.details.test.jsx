import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetBackToCloseForTests } from '../../../hooks/useBackToClose';
import { resetEscapeKeyForTests } from '../../../hooks/useEscapeKey';
import { DESKTOP_SESSION } from '../../../session/sessionContext';
import {
  failure, installCharactersBackend, makeCharacter, makeList, makeOwn, respond,
} from '../../../test/charactersFixtures';
import { VIEWER, renderWindow } from '../../../test/charactersWindowHarness';

const SERIES = [
  { id: 'blue_archive', en: 'Blue Archive', zh: '蔚蓝档案', own: false },
  { id: 'arknights', en: 'Arknights', zh: '明日方舟', own: false },
  { id: 'own:mystory', en: 'My Story', zh: null, own: true },
];
const MIDORI = makeCharacter('d:1', {
  en: 'Midori', zh: '才羽绿', count: 23, series: ['blue_archive'], names: ['さいばミドリ'], mine: ['midori-chan'],
});
const AMIYA = makeCharacter('d:3', { en: 'Amiya', zh: '阿米娅', count: 5, series: ['arknights'] });
const KEI = makeOwn('s:aa', 'Kei', { count: 27, series: ['own:mystory'], series_text: 'My Story' });
const LONER = makeOwn('s:bb', 'Loner', { count: 0, preview: null, examples: 3 });
const ALL_SERIES = [SERIES[0], SERIES[1], { en: 'Bleach', zh: null }];

let backend;

beforeEach(() => {
  localStorage.clear();
  backend = installCharactersBackend({
    list: makeList([MIDORI, AMIYA, KEI, LONER], { series: SERIES, all_series: ALL_SERIES }),
  });
});

afterEach(() => {
  cleanup();
  resetEscapeKeyForTests();
  resetBackToCloseForTests();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const dialog = () => screen.getByRole('dialog');
const inDialog = () => within(dialog());
const panel = () => screen.getByRole('complementary');
const inPanel = () => within(panel());
const press = (key = 'Escape') => fireEvent.keyDown(document.body, { key });

const openDetails = async (name) => {
  fireEvent.click(await inDialog().findByRole('button', { name: `Details of ${name}` }));
  return panel();
};
const edit = () => fireEvent.click(inPanel().getByRole('button', { name: 'Edit' }));
const save = () => fireEvent.click(inPanel().getByRole('button', { name: 'Save' }));
const change = (label, value) => fireEvent.change(inPanel().getByLabelText(label), { target: { value } });
const reloads = () => backend.of('GET', '/characters/list').length;

describe('the details of a character', () => {
  it('shows the picture, the count with the series, the other names and the user\'s names', async () => {
    renderWindow();
    await openDetails('Midori');
    expect(inPanel().getByRole('heading', { name: 'Midori' })).toBeTruthy();
    expect(inPanel().getByText('23 pictures · Blue Archive')).toBeTruthy();
    expect(panel().querySelector('img').getAttribute('src')).toContain('d%3A1.jpg');
    expect(inPanel().getByText('才羽绿, さいばミドリ')).toBeTruthy();
    expect(inPanel().getByText('midori-chan')).toBeTruthy();
  });

  it('says how many pictures an own character was taught with, or how many are missing', async () => {
    renderWindow();
    await openDetails('Kei');
    expect(inPanel().getByText('Taught with 7 pictures.')).toBeTruthy();
    expect(inPanel().getByText('27 pictures · My Story')).toBeTruthy();
    press();
    await openDetails('Loner');
    expect(inPanel().getByText('3 of 5 pictures. Add 2 more so VBLIS can find others.')).toBeTruthy();
    expect(inPanel().getByTestId('character-no-picture')).toBeTruthy();
  });

  it('adds the character to the search and takes it out again', async () => {
    const { onToggle } = renderWindow();
    await openDetails('Amiya');
    fireEvent.click(inPanel().getByRole('button', { name: 'Add to the search' }));
    expect(onToggle.mock.calls[0][0]).toBe(AMIYA);
    fireEvent.click(inPanel().getByRole('button', { name: 'Remove from the search' }));
    expect(onToggle).toHaveBeenCalledTimes(2);
    expect(inPanel().getByRole('button', { name: 'Add to the search' })).toBeTruthy();
  });

  it('goes back with the arrow, and with Esc before the window closes', async () => {
    const { onClose } = renderWindow();
    await openDetails('Amiya');
    fireEvent.click(inPanel().getByRole('button', { name: 'Back' }));
    expect(screen.queryByRole('complementary')).toBeNull();

    fireEvent.click(inDialog().getByRole('button', { name: 'Details of Amiya' }));
    press();
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    press();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('leaves the edit mode with Esc, then the details, then the window', async () => {
    const { onClose } = renderWindow();
    await openDetails('Kei');
    edit();
    expect(inPanel().getByRole('button', { name: 'Save' })).toBeTruthy();
    press();
    expect(inPanel().queryByRole('button', { name: 'Save' })).toBeNull();
    expect(inPanel().getByRole('button', { name: 'Edit' })).toBeTruthy();
    press();
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    press();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('has no Edit for a viewer or on a read-only copy', async () => {
    renderWindow({ session: VIEWER });
    await openDetails('Kei');
    expect(inPanel().queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(inPanel().getByRole('button', { name: 'Add to the search' })).toBeTruthy();
    cleanup();
    renderWindow({ session: DESKTOP_SESSION, readOnly: true });
    await openDetails('Kei');
    expect(inPanel().queryByRole('button', { name: 'Edit' })).toBeNull();
  });
});

describe('editing the user\'s names of a listed character', () => {
  it('turns the fields into inputs, with only the user\'s names for a listed character', async () => {
    renderWindow();
    await openDetails('Midori');
    edit();
    expect(inPanel().queryByLabelText('Name')).toBeNull();
    expect(inPanel().queryByLabelText('Series (optional)')).toBeNull();
    expect(inPanel().getByRole('button', { name: 'Remove midori-chan' })).toBeTruthy();
    expect(inPanel().queryByRole('button', { name: 'Delete character' })).toBeNull();
    expect(inPanel().getByRole('button', { name: 'Save' }).disabled).toBe(true);
  });

  it('adds names with Enter, not while an input method composes, and sends only the names', async () => {
    backend.on('POST /characters/d%3A1/names', () => respond({ names: [] }));
    renderWindow();
    await openDetails('Midori');
    edit();
    const field = inPanel().getByLabelText('Your names for this character');
    fireEvent.change(field, { target: { value: 'ミドリ' } });
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 });
    expect(inPanel().queryByRole('button', { name: 'Remove ミドリ' })).toBeNull();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(inPanel().getByRole('button', { name: 'Remove ミドリ' })).toBeTruthy();
    expect(field.value).toBe('');
    // A repeat in another case is not added twice
    fireEvent.change(field, { target: { value: 'MIDORI-CHAN' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(inPanel().getAllByRole('button', { name: /^Remove/ })).toHaveLength(2);

    // A name still in the field counts when Save is pressed
    fireEvent.change(field, { target: { value: 'みどり' } });
    const before = reloads();
    save();
    await waitFor(() => expect(backend.of('POST', '/characters/d%3A1/names')).toHaveLength(1));
    expect(backend.of('POST', '/characters/d%3A1/names')[0].body).toEqual({ names: ['midori-chan', 'ミドリ', 'みどり'] });
    expect(backend.calls.some((call) => call.method === 'PATCH')).toBe(false);
    await waitFor(() => expect(reloads()).toBe(before + 1));
    await waitFor(() => expect(inPanel().queryByRole('button', { name: 'Save' })).toBeNull());
  });

  it('removes a name with its x', async () => {
    backend.on('POST /characters/d%3A1/names', () => respond({ names: [] }));
    renderWindow();
    await openDetails('Midori');
    edit();
    fireEvent.click(inPanel().getByRole('button', { name: 'Remove midori-chan' }));
    save();
    await waitFor(() => expect(backend.of('POST', '/characters/d%3A1/names')[0]?.body).toEqual({ names: [] }));
  });

  it('shows a refusal in place and stays in the edit mode', async () => {
    backend.on('POST /characters/d%3A1/names', () => failure(500, null));
    renderWindow();
    await openDetails('Midori');
    edit();
    const field = inPanel().getByLabelText('Your names for this character');
    fireEvent.change(field, { target: { value: 'x' } });
    const before = reloads();
    save();
    expect((await inPanel().findByRole('alert')).textContent).toBeTruthy();
    expect(inPanel().getByRole('button', { name: 'Save' })).toBeTruthy();
    expect(reloads()).toBe(before);
  });
});

describe('editing an own character', () => {
  it('turns Name, Series and the names into inputs', async () => {
    renderWindow();
    await openDetails('Kei');
    edit();
    expect(inPanel().getByLabelText('Name').value).toBe('Kei');
    expect(inPanel().getByLabelText('Series (optional)').value).toBe('My Story');
    expect(inPanel().getByRole('button', { name: 'Save' }).disabled).toBe(true);
    expect(inPanel().getByRole('button', { name: 'Delete character' })).toBeTruthy();
  });

  it('sends only the name when only the name changed', async () => {
    backend.on('PATCH /characters/own/s%3Aaa', () => respond({}));
    renderWindow();
    await openDetails('Kei');
    edit();
    change('Name', '  Kei 2 ');
    save();
    await waitFor(() => expect(backend.of('PATCH', '/characters/own/s%3Aaa')).toHaveLength(1));
    expect(backend.of('PATCH', '/characters/own/s%3Aaa')[0].body).toEqual({ name: 'Kei 2' });
    expect(backend.calls.some((call) => call.path.endsWith('/names'))).toBe(false);
  });

  it('sends only the series when only the series changed, and an empty one to remove it', async () => {
    backend.on('PATCH /characters/own/s%3Aaa', () => respond({}));
    renderWindow();
    await openDetails('Kei');
    edit();
    change('Series (optional)', '');
    save();
    await waitFor(() => expect(backend.of('PATCH', '/characters/own/s%3Aaa')).toHaveLength(1));
    expect(backend.of('PATCH', '/characters/own/s%3Aaa')[0].body).toEqual({ series: '' });
  });

  it('sends the changes and the names in their own requests, and loads the list again', async () => {
    backend.on('PATCH /characters/own/s%3Aaa', () => respond({}));
    backend.on('POST /characters/s%3Aaa/names', () => respond({}));
    renderWindow();
    await openDetails('Kei');
    edit();
    change('Name', 'Keiko');
    change('Series (optional)', 'Arknights');
    fireEvent.change(inPanel().getByLabelText('Your names for this character'), { target: { value: 'kei-chan' } });
    const before = reloads();
    save();
    await waitFor(() => expect(backend.of('POST', '/characters/s%3Aaa/names')).toHaveLength(1));
    expect(backend.of('PATCH', '/characters/own/s%3Aaa')[0].body).toEqual({ name: 'Keiko', series: 'Arknights' });
    expect(backend.of('POST', '/characters/s%3Aaa/names')[0].body).toEqual({ names: ['kei-chan'] });
    await waitFor(() => expect(reloads()).toBeGreaterThan(before));
  });

  it('suggests series in the interface language, found by either name, and offers a new one', async () => {
    renderWindow();
    await openDetails('Kei');
    edit();
    const series = inPanel().getByLabelText('Series (optional)');
    fireEvent.change(series, { target: { value: '蔚蓝' } });
    expect(screen.getByRole('option', { name: /Blue Archive/ })).toBeTruthy();
    fireEvent.change(series, { target: { value: 'bleach' } });
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Bleach']);
    fireEvent.change(series, { target: { value: 'Brand new' } });
    fireEvent.click(screen.getByRole('option', { name: 'New series “Brand new”' }));
    expect(series.value).toBe('Brand new');
  });

  it('says in its own sentence that the name is taken, and sends nothing else', async () => {
    backend.on('PATCH /characters/own/s%3Aaa', () => failure(409, 'duplicate_name'));
    renderWindow();
    await openDetails('Kei');
    edit();
    change('Name', 'Loner');
    fireEvent.change(inPanel().getByLabelText('Your names for this character'), { target: { value: 'kei-chan' } });
    const before = reloads();
    save();
    expect((await inPanel().findByRole('alert')).textContent).toBe('You already have a character with that name.');
    expect(backend.calls.some((call) => call.path.endsWith('/names'))).toBe(false);
    expect(reloads()).toBe(before);
    expect(inPanel().getByRole('button', { name: 'Save' })).toBeTruthy();
  });

  it('cannot save an empty name', async () => {
    renderWindow();
    await openDetails('Kei');
    edit();
    change('Name', '   ');
    change('Series (optional)', 'Other');
    expect(inPanel().getByRole('button', { name: 'Save' }).disabled).toBe(true);
  });

  it('asks before it deletes, can say no, and deletes with the encoded id', async () => {
    backend.on('POST /characters/own/s%3Aaa/delete', () => respond({}));
    renderWindow();
    await openDetails('Kei');
    edit();
    fireEvent.click(inPanel().getByRole('button', { name: 'Delete character' }));
    expect(inPanel().getByText('Delete Kei? Your pictures stay. Only the name is removed from them.')).toBeTruthy();
    // The Cancel of the confirmation is the last one
    fireEvent.click(inPanel().getAllByRole('button', { name: 'Cancel' }).at(-1));
    expect(backend.of('POST', '/characters/own/s%3Aaa/delete')).toHaveLength(0);
    expect(inPanel().queryByText(/Your pictures stay/)).toBeNull();

    fireEvent.click(inPanel().getByRole('button', { name: 'Delete character' }));
    const before = reloads();
    fireEvent.click(inPanel().getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(backend.of('POST', '/characters/own/s%3Aaa/delete')).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('complementary')).toBeNull());
    await waitFor(() => expect(reloads()).toBe(before + 1));
  });

  it('closes the confirmation first with Esc', async () => {
    renderWindow();
    await openDetails('Kei');
    edit();
    fireEvent.click(inPanel().getByRole('button', { name: 'Delete character' }));
    press();
    expect(inPanel().getByRole('button', { name: 'Delete character' })).toBeTruthy();
    expect(inPanel().getByRole('button', { name: 'Save' })).toBeTruthy();
  });

  it('shows why a delete failed', async () => {
    backend.on('POST /characters/own/s%3Aaa/delete', () => failure(404, 'not_found'));
    renderWindow();
    await openDetails('Kei');
    edit();
    fireEvent.click(inPanel().getByRole('button', { name: 'Delete character' }));
    fireEvent.click(inPanel().getByRole('button', { name: 'Delete' }));
    expect((await inPanel().findByRole('alert')).textContent).toBe('Those pictures aren\'t there any more.');
    expect(screen.getByRole('complementary')).toBeTruthy();
  });

  it('falls back to All when the series being looked at is gone after a change', async () => {
    backend.on('PATCH /characters/own/s%3Aaa', () => {
      backend.list = makeList([MIDORI, AMIYA, { ...KEI, series: [], series_text: null }, LONER], { series: SERIES.slice(0, 2), all_series: ALL_SERIES });
      return respond({});
    });
    renderWindow();
    await inDialog().findByRole('button', { name: /^Midori/ });
    fireEvent.click(inDialog().getByRole('tab', { name: 'My Story 1' }));
    expect(inDialog().getByRole('tab', { name: 'My Story 1' }).getAttribute('aria-selected')).toBe('true');
    await openDetails('Kei');
    edit();
    change('Series (optional)', '');
    save();
    await waitFor(() => expect(inDialog().getByRole('tab', { name: 'All 4' }).getAttribute('aria-selected')).toBe('true'));
    expect(inDialog().queryByRole('tab', { name: /My Story/ })).toBeNull();
  });
});
