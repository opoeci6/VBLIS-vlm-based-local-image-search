import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetBackToCloseForTests } from '../../../hooks/useBackToClose';
import { resetEscapeKeyForTests } from '../../../hooks/useEscapeKey';
import {
  deferred, failure, installCharactersBackend, makeCharacter, makeGroup, makeList, makeUnknown, respond,
} from '../../../test/charactersFixtures';
import { VIEWER, renderWindow } from '../../../test/charactersWindowHarness';

const SERIES = [{ id: 'blue_archive', en: 'Blue Archive', zh: '蔚蓝档案', own: false }];
const MIDORI = makeCharacter('d:1', { en: 'Midori', zh: '才羽绿', count: 23, series: ['blue_archive'] });
const SUGGESTED_MIDORI = {
  id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false, count: 23, exact: false,
  series: [{ id: 'blue_archive', en: 'Blue Archive', zh: '蔚蓝档案' }],
};

const GROUPS = [makeGroup('g1', 4, ['/u/a.jpg', '/u/b.jpg']), makeGroup('g2', 2), makeGroup('g3', 1)];
const PICTURES = [
  { id: '/u/a.jpg', path: '/u/a.jpg', media_type: 'image', sure: true },
  { id: '/u/b.jpg', path: '/u/b.jpg', media_type: 'image', sure: true },
  { id: '/u/c.jpg', path: '/u/c.jpg', media_type: 'image', sure: false },
  { id: '/u/d.jpg', path: '/u/d.jpg', media_type: 'image', sure: true },
];

let backend;

beforeEach(() => {
  localStorage.clear();
  backend = installCharactersBackend({
    list: makeList([MIDORI], { series: SERIES, all_series: SERIES }),
    unknown: makeUnknown(GROUPS, { grouped: 100 }),
  });
  backend.suggestions = [SUGGESTED_MIDORI];
  backend.on('GET /characters/unknown/g1', () => respond({ id: 'g1', count: 4, pictures: PICTURES }));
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
const press = (key = 'Escape') => fireEvent.keyDown(document.body, { key });
const groupButton = (pictures) => inDialog().findByRole('button', { name: `Open the group of ${pictures}` });
const ticks = () => inDialog().getAllByRole('button', { name: /^Picture \d/ });
const pressed = () => ticks().map((tick) => tick.getAttribute('aria-pressed'));
const count = (method, path) => backend.of(method, path).length;

// Opens group g1 and waits for its pictures
const openFirstGroup = async () => {
  const view = renderWindow({ startSection: 'unknown' });
  fireEvent.click(await groupButton('4 pictures'));
  await inDialog().findByRole('button', { name: 'Picture 1' });
  return view;
};

const who = () => inDialog().getByPlaceholderText('Who is this?');
const type = (text) => fireEvent.change(who(), { target: { value: text } });

describe('Unrecognized: the groups', () => {
  it('loads when the section opens, with a spinner first, and says what it is', async () => {
    renderWindow({ startSection: 'unknown' });
    expect(inDialog().getByRole('status').textContent).toBe('Looking for pictures to group');
    await groupButton('4 pictures');
    expect(count('GET', '/characters/unknown')).toBe(1);
    expect(inDialog().getByText(/^These pictures show a character VBLIS can't name\./).textContent).toBe(
      'These pictures show a character VBLIS can\'t name. It put the ones that look alike together: 100 pictures in 3 groups. Name a group, and VBLIS finds more pictures of that character.'
    );
    expect(inDialog().getByRole('tab', { name: 'Unrecognized 3' }).getAttribute('aria-selected')).toBe('true');
    expect(inDialog().getByText('4 pictures')).toBeTruthy();
    expect(inDialog().getByText('1 picture')).toBeTruthy();
    // No sort and no switch of the view: they are for characters
    expect(inDialog().queryByRole('button', { name: 'List' })).toBeNull();
    expect(inDialog().queryByRole('button', { name: /^Sort/ })).toBeNull();
  });

  it('asks only while the section is open, and again when it is opened again', async () => {
    renderWindow();
    await inDialog().findByRole('button', { name: /^Midori/ });
    expect(count('GET', '/characters/unknown')).toBe(0);
    fireEvent.click(inDialog().getByRole('tab', { name: /^Unrecognized/ }));
    await groupButton('4 pictures');
    fireEvent.click(inDialog().getByRole('tab', { name: 'All 1' }));
    fireEvent.click(inDialog().getByRole('tab', { name: 'Unrecognized 3' }));
    await waitFor(() => expect(count('GET', '/characters/unknown')).toBe(2));
  });

  it('says when there is nothing to name', async () => {
    backend.unknown = makeUnknown([]);
    renderWindow({ startSection: 'unknown' });
    expect(await inDialog().findByText(/There are no groups to name right now/)).toBeTruthy();
  });

  it('offers Retry when loading fails', async () => {
    let attempts = 0;
    backend.on('GET /characters/unknown', () => {
      attempts += 1;
      return attempts === 1 ? failure(500, null) : respond(backend.unknown);
    });
    renderWindow({ startSection: 'unknown' });
    expect(await inDialog().findByText('Couldn\'t load the unrecognized pictures.')).toBeTruthy();
    fireEvent.click(inDialog().getByRole('button', { name: 'Retry' }));
    await groupButton('4 pictures');
    expect(attempts).toBe(2);
  });

  it('keeps the groups on screen while it loads again', async () => {
    renderWindow({ startSection: 'unknown' });
    await groupButton('4 pictures');
    const later = deferred();
    backend.on('GET /characters/unknown', () => later.promise);
    fireEvent.click(inDialog().getByRole('tab', { name: 'All 1' }));
    fireEvent.click(inDialog().getByRole('tab', { name: 'Unrecognized 3' }));
    expect(await groupButton('4 pictures')).toBeTruthy();
    later.resolve(respond(makeUnknown([GROUPS[1]])));
    await waitFor(() => expect(inDialog().queryByRole('button', { name: 'Open the group of 4 pictures' })).toBeNull());
  });

  it('is not there for a viewer', async () => {
    renderWindow({ session: VIEWER, startSection: 'unknown' });
    await inDialog().findByRole('button', { name: /^Midori/ });
    expect(inDialog().queryByRole('tab', { name: /Unrecognized/ })).toBeNull();
  });
});

describe('Unrecognized: a group', () => {
  it('opens a group with the surest pictures ticked, and goes back', async () => {
    await openFirstGroup();
    expect(count('GET', '/characters/unknown/g1')).toBe(1);
    expect(inDialog().getByRole('heading', { name: '4 pictures that look alike' })).toBeTruthy();
    expect(inDialog().getByText('Tick the ones that show the same character. The surest are ticked already.')).toBeTruthy();
    expect(pressed()).toEqual(['true', 'true', 'false', 'true']);
    fireEvent.click(ticks()[2]);
    fireEvent.click(ticks()[0]);
    expect(pressed()).toEqual(['false', 'true', 'true', 'true']);
    fireEvent.click(inDialog().getByRole('button', { name: 'Back to the groups' }));
    await groupButton('4 pictures');
  });

  it('goes back with Esc before the window closes', async () => {
    const { onClose } = await openFirstGroup();
    press();
    await groupButton('4 pictures');
    expect(onClose).not.toHaveBeenCalled();
    press();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('shows a sentence with Retry when the group does not load', async () => {
    let attempts = 0;
    backend.on('GET /characters/unknown/g1', () => {
      attempts += 1;
      return attempts === 1 ? failure(500, null) : respond({ id: 'g1', count: 4, pictures: PICTURES });
    });
    renderWindow({ startSection: 'unknown' });
    fireEvent.click(await groupButton('4 pictures'));
    expect((await inDialog().findByRole('alert')).textContent).toContain('Retry');
    fireEvent.click(inDialog().getByRole('button', { name: 'Retry' }));
    await inDialog().findByRole('button', { name: 'Picture 1' });
  });

  it('goes back to the groups with a toast when the group is gone', async () => {
    backend.on('GET /characters/unknown/g1', () => failure(404, 'not_found'));
    const { setToast } = renderWindow({ startSection: 'unknown' });
    fireEvent.click(await groupButton('4 pictures'));
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({
      message: 'That group has changed. Here are the groups as they are now.', type: 'info',
    }));
    await groupButton('4 pictures');
    await waitFor(() => expect(count('GET', '/characters/unknown')).toBe(2));
  });
});

describe('Unrecognized: naming', () => {
  it('names the ticked pictures as an existing character, tells it, goes back and loads both lists again', async () => {
    backend.on('POST /characters/mark', () => respond({ marked: 3, character: { id: 'd:1' }, own: null }));
    const { setToast } = await openFirstGroup();
    type('mid');
    fireEvent.click(await screen.findByRole('option', { name: /Midori/ }));
    expect(inDialog().queryByLabelText('Series (optional)')).toBeNull();
    const lists = count('GET', '/characters/list');
    fireEvent.click(inDialog().getByRole('button', { name: 'Name 3 pictures' }));

    await waitFor(() => expect(count('POST', '/characters/mark')).toBe(1));
    expect(backend.of('POST', '/characters/mark')[0].body).toEqual({ paths: ['/u/a.jpg', '/u/b.jpg', '/u/d.jpg'], character_id: 'd:1' });
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({ message: '3 pictures added to Midori', type: 'success' }));
    await groupButton('4 pictures');
    await waitFor(() => expect(count('GET', '/characters/list')).toBe(lists + 1));
    expect(count('GET', '/characters/unknown')).toBe(2);
  });

  it('names them as a new character with a series, and says VBLIS looks for more', async () => {
    backend.on('POST /characters/mark', () => respond({ marked: 7, character: { id: 's:new' }, own: { id: 's:new', name: 'Kei', examples: 7, needed: 5 } }));
    const { setToast } = await openFirstGroup();
    type('Kei');
    fireEvent.click(await screen.findByRole('option', { name: 'Create “Kei”' }));
    expect(inDialog().getByText('With 5 pictures or more, VBLIS finds the others by itself.')).toBeTruthy();

    const series = inDialog().getByPlaceholderText('Series (optional)');
    fireEvent.change(series, { target: { value: 'blue' } });
    fireEvent.click(screen.getByRole('option', { name: /Blue Archive/ }));
    expect(series.value).toBe('Blue Archive');
    fireEvent.click(inDialog().getByRole('button', { name: 'Name 3 pictures' }));

    await waitFor(() => expect(count('POST', '/characters/mark')).toBe(1));
    expect(backend.of('POST', '/characters/mark')[0].body).toEqual({
      paths: ['/u/a.jpg', '/u/b.jpg', '/u/d.jpg'], name: 'Kei', series: 'Blue Archive',
    });
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({
      message: 'Kei added. VBLIS now looks for more pictures of Kei.', type: 'success',
    }));
  });

  it('says how many more pictures a new character needs', async () => {
    backend.on('POST /characters/mark', () => respond({ marked: 3, character: { id: 's:new' }, own: { id: 's:new', name: 'Kei', examples: 3, needed: 5 } }));
    const { setToast } = await openFirstGroup();
    type('Kei');
    fireEvent.click(await screen.findByRole('option', { name: 'Create “Kei”' }));
    fireEvent.click(inDialog().getByRole('button', { name: 'Name 3 pictures' }));
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({
      message: 'Kei added. 2 more pictures, and VBLIS finds the others by itself.', type: 'info',
    }));
  });

  it('counts the ticks in the button and the hint, and cannot name nothing', async () => {
    await openFirstGroup();
    type('Kei');
    fireEvent.click(await screen.findByRole('option', { name: 'Create “Kei”' }));
    fireEvent.click(ticks()[0]);
    expect(inDialog().getByRole('button', { name: 'Name 2 pictures' })).toBeTruthy();
    fireEvent.click(ticks()[1]);
    fireEvent.click(ticks()[3]);
    const button = inDialog().getByRole('button', { name: 'Nothing ticked' });
    expect(button.disabled).toBe(true);
    fireEvent.click(ticks()[0]);
    expect(inDialog().getByRole('button', { name: 'Name 1 picture' }).disabled).toBe(false);
  });

  it('takes a choice back with its x', async () => {
    await openFirstGroup();
    type('mid');
    fireEvent.click(await screen.findByRole('option', { name: /Midori/ }));
    fireEvent.click(inDialog().getByRole('button', { name: 'Choose someone else instead of Midori' }));
    expect(who().value).toBe('');
    expect(inDialog().queryByRole('button', { name: 'Name 3 pictures' })).toBeNull();
  });

  it('shows the taken name in place and stays on the group', async () => {
    backend.on('POST /characters/mark', () => failure(409, 'duplicate_name'));
    await openFirstGroup();
    type('Kei');
    fireEvent.click(await screen.findByRole('option', { name: 'Create “Kei”' }));
    fireEvent.click(inDialog().getByRole('button', { name: 'Name 3 pictures' }));
    expect((await inDialog().findByRole('alert')).textContent).toBe('You already have a character with that name.');
    expect(inDialog().getByRole('button', { name: 'Name 3 pictures' }).disabled).toBe(false);
    expect(count('GET', '/characters/unknown')).toBe(1);
  });

  it('goes back to the groups with a toast when the pictures are not in the index any more', async () => {
    backend.on('POST /characters/mark', () => failure(404, 'not_found'));
    const { setToast } = await openFirstGroup();
    type('mid');
    fireEvent.click(await screen.findByRole('option', { name: /Midori/ }));
    fireEvent.click(inDialog().getByRole('button', { name: 'Name 3 pictures' }));
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({
      message: 'That group has changed. Here are the groups as they are now.', type: 'info',
    }));
    await groupButton('4 pictures');
  });
});

describe('Unrecognized: hiding', () => {
  it('hides a group with all its pictures, tells it with Undo, and loads again', async () => {
    backend.on('POST /characters/hide', () => respond({ hidden: 4 }));
    const { setToast } = await openFirstGroup();
    fireEvent.click(inDialog().getByRole('button', { name: 'Hide group' }));
    await waitFor(() => expect(count('POST', '/characters/hide')).toBe(1));
    const paths = ['/u/a.jpg', '/u/b.jpg', '/u/c.jpg', '/u/d.jpg'];
    expect(backend.of('POST', '/characters/hide')[0].body).toEqual({ paths });
    await waitFor(() => expect(setToast).toHaveBeenCalledTimes(1));
    const toast = setToast.mock.calls[0][0];
    expect(toast).toMatchObject({ message: 'Group hidden', type: 'success', action: { label: 'Undo' } });
    await waitFor(() => expect(count('GET', '/characters/unknown')).toBe(2));

    backend.on('POST /characters/unhide', () => respond({ hidden: 0 }));
    await toast.action.onClick();
    expect(backend.of('POST', '/characters/unhide')[0].body).toEqual({ paths });
    await waitFor(() => expect(count('GET', '/characters/unknown')).toBe(3));
    expect(setToast).toHaveBeenLastCalledWith({ message: 'The group is back.', type: 'success' });
  });

  it('says when Undo failed', async () => {
    backend.on('POST /characters/hide', () => respond({ hidden: 4 }));
    const { setToast } = await openFirstGroup();
    fireEvent.click(inDialog().getByRole('button', { name: 'Hide group' }));
    await waitFor(() => expect(setToast).toHaveBeenCalledTimes(1));
    backend.on('POST /characters/unhide', () => failure(409, 'unavailable'));
    await setToast.mock.calls[0][0].action.onClick();
    expect(setToast).toHaveBeenLastCalledWith({ message: "Your characters can't be saved right now. Try again in a moment.", type: 'error' });
  });
});

describe('Unrecognized: the hidden pictures', () => {
  const HIDDEN = {
    pictures: 5,
    groups: [
      { id: 'h1', count: 3, pictures: ['/h/a.jpg', '/h/b.jpg', '/h/c.jpg'].map((path) => ({ path, media_type: 'image' })) },
      { id: 'others', count: 2, pictures: ['/h/x.jpg', '/h/y.jpg'].map((path) => ({ path, media_type: 'image' })) },
    ],
  };

  const openHidden = async () => {
    backend.unknown = makeUnknown(GROUPS, { grouped: 100, hidden: 5 });
    const view = renderWindow({ startSection: 'unknown' });
    await groupButton('4 pictures');
    expect(inDialog().getByText('5 pictures are hidden.')).toBeTruthy();
    fireEvent.click(inDialog().getByRole('button', { name: 'Show hidden pictures' }));
    await inDialog().findByRole('heading', { name: 'Hidden pictures' });
    return view;
  };

  beforeEach(() => {
    backend.on('GET /characters/unknown/hidden', () => respond(HIDDEN));
  });

  it('says how many pictures are hidden at the top, and lists them in groups', async () => {
    await openHidden();
    expect(await inDialog().findByText('3 pictures')).toBeTruthy();
    expect(inDialog().getByText('Others: 2 pictures')).toBeTruthy();
    expect(inDialog().getAllByRole('button', { name: 'Show again' })).toHaveLength(2);
    expect(inDialog().queryByRole('button', { name: /Open the group/ })).toBeNull();
  });

  it('shows one group again, tells it, and loads both lists again', async () => {
    const { setToast } = await openHidden();
    backend.on('POST /characters/unhide', () => {
      backend.handlers['GET /characters/unknown/hidden'] = () => respond({ pictures: 2, groups: [HIDDEN.groups[1]] });
      return respond({ hidden: 2 });
    });
    fireEvent.click((await inDialog().findAllByRole('button', { name: 'Show again' }))[0]);
    await waitFor(() => expect(count('POST', '/characters/unhide')).toBe(1));
    expect(backend.of('POST', '/characters/unhide')[0].body).toEqual({ paths: ['/h/a.jpg', '/h/b.jpg', '/h/c.jpg'] });
    await waitFor(() => expect(inDialog().getAllByRole('button', { name: 'Show again' })).toHaveLength(1));
    expect(setToast).toHaveBeenCalledWith({ message: '3 pictures are back in Unrecognized.', type: 'success' });
    expect(count('GET', '/characters/unknown')).toBe(2);
  });

  it('shows all of them again and goes back to the groups', async () => {
    const { setToast } = await openHidden();
    backend.on('POST /characters/unhide', () => respond({ hidden: 0 }));
    fireEvent.click(await inDialog().findByRole('button', { name: 'Show all again' }));
    await waitFor(() => expect(count('POST', '/characters/unhide')).toBe(1));
    expect(backend.of('POST', '/characters/unhide')[0].body).toBeUndefined();
    await groupButton('4 pictures');
    expect(setToast).toHaveBeenCalledWith({ message: '5 pictures are back in Unrecognized.', type: 'success' });
  });

  it('says why showing them again failed, and stays', async () => {
    await openHidden();
    backend.on('POST /characters/unhide', () => failure(500, null));
    fireEvent.click((await inDialog().findAllByRole('button', { name: 'Show again' }))[0]);
    expect((await inDialog().findByRole('alert')).textContent).toBeTruthy();
    expect(inDialog().getByRole('heading', { name: 'Hidden pictures' })).toBeTruthy();
  });

  it('offers Retry when the hidden pictures do not load, and goes back with Esc before the window closes', async () => {
    backend.on('GET /characters/unknown/hidden', () => failure(500, null));
    const { onClose } = await openHidden();
    expect(await inDialog().findByText("Couldn't load the hidden pictures.")).toBeTruthy();
    backend.on('GET /characters/unknown/hidden', () => respond(HIDDEN));
    fireEvent.click(inDialog().getByRole('button', { name: 'Retry' }));
    expect(await inDialog().findByText('3 pictures')).toBeTruthy();
    press();
    await groupButton('4 pictures');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('says when nothing is hidden', async () => {
    backend.on('GET /characters/unknown/hidden', () => respond({ pictures: 0, groups: [] }));
    await openHidden();
    expect(await inDialog().findByText('Nothing is hidden.')).toBeTruthy();
    expect(inDialog().queryByRole('button', { name: 'Show all again' })).toBeNull();
  });
});
