import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import i18n from '../../../i18n';
import { resetBackToCloseForTests } from '../../../hooks/useBackToClose';
import { resetEscapeKeyForTests } from '../../../hooks/useEscapeKey';
import {
  deferred, failure, installCharactersBackend, makeCharacter, makeList, makeMarked, makeMore, makeMorePicture, makeNamed,
  makeRefusedPicture, respond,
} from '../../../test/charactersFixtures';
import { renderWindow } from '../../../test/charactersWindowHarness';

const MIDORI = makeCharacter('d:1', { en: 'Midori', zh: '才羽绿', count: 23 });
const MOMOI = makeNamed('d:2', 'Momoi', '才羽桃井');
const AMIYA = makeNamed('d:3', 'Amiya', '阿米娅');

const named = (character) => ({ id: character.id, en: character.en, zh: character.zh, name: null, own: false, source: 'auto' });
const SETTLED = () => [
  makeMorePicture('/s/a.jpg', { characters: [named(MIDORI)] }),
  makeMorePicture('/s/b.jpg', { characters: [named(MIDORI), MOMOI] }),
];
const REFUSED = () => [
  makeRefusedPicture('/r/a.jpg', [MOMOI, AMIYA], { characters: [named(MIDORI)] }),
  makeRefusedPicture('/r/b.jpg', [AMIYA], { characters: [named(MOMOI)] }),
];

let backend;

beforeEach(() => {
  localStorage.clear();
  backend = installCharactersBackend({ list: makeList([MIDORI]) });
  backend.more = makeMore([makeMorePicture('/m/a.jpg', { maybe: [MOMOI] })], { dismissed: 2 });
  backend.settled = makeMarked(SETTLED());
  backend.refused = makeMarked(REFUSED());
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
const count = (method, path) => backend.of(method, path).length;
const MORE = '/characters/more?offset=0&limit=60';
const SETTLED_PATH = (offset = 0) => `/characters/more/settled?offset=${offset}&limit=60`;
const REFUSED_PATH = (offset = 0) => `/characters/refused?offset=${offset}&limit=60`;
const press = (key = 'Escape') => fireEvent.keyDown(document.body, { key });
const settledCards = () => inDialog().queryAllByTestId('settled-card');
const refusedCards = () => inDialog().queryAllByTestId('refused-card');
const namesOf = (element) => element.querySelector('p').textContent;

const openMarked = async (options = {}) => {
  const view = renderWindow({ startSection: 'more', ...options });
  fireEvent.click(await inDialog().findByRole('button', { name: 'See marked pictures' }));
  await inDialog().findByRole('heading', { name: 'Marked pictures' });
  return view;
};

describe('Marked pictures: opening and closing', () => {
  it('opens from the footer of the More page and shows both sections with their counts', async () => {
    await openMarked();
    expect(await inDialog().findByRole('heading', { name: 'No one else 2' })).toBeTruthy();
    expect(inDialog().getByRole('heading', { name: 'Not this character 2' })).toBeTruthy();
    expect(settledCards()).toHaveLength(2);
    expect(refusedCards()).toHaveLength(2);
    expect(namesOf(settledCards()[1])).toBe('Midori, Momoi');
    expect(namesOf(refusedCards()[0])).toBe('Midori');
    expect(within(refusedCards()[0]).getByRole('button', { name: 'Undo: not Momoi' })).toBeTruthy();
    expect(within(refusedCards()[0]).getByRole('button', { name: 'Undo: not Amiya' })).toBeTruthy();
    expect(within(refusedCards()[1]).getAllByRole('button', { name: /^Undo: not / })).toHaveLength(1);
    // The More page is not on screen meanwhile
    expect(inDialog().queryAllByTestId('more-card')).toHaveLength(0);
  });

  it('goes back with the Back button, and loads the More page again', async () => {
    await openMarked();
    await inDialog().findByRole('heading', { name: 'No one else 2' });
    const loads = count('GET', MORE);
    fireEvent.click(inDialog().getByRole('button', { name: 'Back to May show more characters' }));
    expect(await inDialog().findAllByTestId('more-card')).toHaveLength(1);
    expect(inDialog().queryByRole('heading', { name: 'Marked pictures' })).toBeNull();
    await waitFor(() => expect(count('GET', MORE)).toBe(loads + 1));
  });

  it('goes back with Esc before the window closes, and loads the More page again', async () => {
    const { onClose } = await openMarked();
    await inDialog().findByRole('heading', { name: 'No one else 2' });
    const loads = count('GET', MORE);
    press();
    expect(await inDialog().findAllByTestId('more-card')).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(count('GET', MORE)).toBe(loads + 1));
    press();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('brings a restored picture back to the More page', async () => {
    backend.on('POST /characters/more/restore', () => {
      backend.more = makeMore([makeMorePicture('/m/a.jpg'), makeMorePicture('/s/a.jpg')], { dismissed: 1 });
      return respond({ count: 2, dismissed: 1 });
    });
    await openMarked();
    await inDialog().findByRole('heading', { name: 'No one else 2' });
    fireEvent.click(within(settledCards()[0]).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(settledCards()).toHaveLength(1));
    press();
    await waitFor(() => expect(inDialog().queryAllByTestId('more-card')).toHaveLength(2));
  });

  it('is left when another section is chosen, and the window footer is not shown on it', async () => {
    const { onShow } = await openMarked({ selected: [MIDORI] });
    expect(inDialog().queryByRole('button', { name: 'Show pictures' })).toBeNull();
    press();
    expect(await inDialog().findByRole('button', { name: 'Show pictures' })).toBeTruthy();
    fireEvent.click(inDialog().getByRole('button', { name: 'See marked pictures' }));
    await inDialog().findByRole('heading', { name: 'Marked pictures' });
    fireEvent.click(inDialog().getByRole('tab', { name: /^All/ }));
    expect(inDialog().queryByRole('heading', { name: 'Marked pictures' })).toBeNull();
    expect(onShow).not.toHaveBeenCalled();
  });

  it('is not there for a viewer: the section is not', async () => {
    renderWindow({ readOnly: true, startSection: 'more' });
    await inDialog().findByRole('button', { name: /^Midori/ });
    expect(inDialog().queryByRole('button', { name: 'See marked pictures' })).toBeNull();
    expect(count('GET', SETTLED_PATH())).toBe(0);
  });
});

describe('Marked pictures: loading', () => {
  it('shows a spinner per section, and says when a section is empty', async () => {
    const answer = deferred();
    backend.on(`GET ${SETTLED_PATH()}`, () => answer.promise);
    backend.refused = makeMarked([]);
    await openMarked();
    expect(await inDialog().findByText('No character is marked as not in a picture.')).toBeTruthy();
    expect(inDialog().getByRole('status').textContent).toBe('Loading the pictures');
    answer.resolve(respond(makeMarked([])));
    expect(await inDialog().findByText('No pictures are marked as having no one else.')).toBeTruthy();
    expect(inDialog().getByRole('heading', { name: 'No one else 0' })).toBeTruthy();
  });

  it('offers Retry for a section that does not load, and the other one is not hurt', async () => {
    let attempts = 0;
    backend.on(`GET ${REFUSED_PATH()}`, () => {
      attempts += 1;
      return attempts === 1 ? failure(500, null) : respond(makeMarked(REFUSED()));
    });
    await openMarked();
    expect(await inDialog().findByRole('alert')).toBeTruthy();
    expect(settledCards()).toHaveLength(2);
    fireEvent.click(inDialog().getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(refusedCards()).toHaveLength(2));
    expect(attempts).toBe(2);
  });

  it('shows 60 at a time in each section and asks for the next ones with Load more', async () => {
    const many = (prefix, length) => Array.from({ length }, (_, index) => makeMorePicture(`/${prefix}/p${String(index).padStart(3, '0')}.jpg`));
    backend.settled = makeMarked(many('s', 70));
    backend.refused = makeMarked(many('r', 3).map((picture) => ({ ...picture, refused: [MOMOI] })));
    await openMarked();
    await waitFor(() => expect(settledCards()).toHaveLength(60));
    expect(refusedCards()).toHaveLength(3);
    expect(inDialog().getByRole('heading', { name: 'No one else 70' })).toBeTruthy();
    // Only the first section has more
    const more = inDialog().getByRole('button', { name: 'Load more' });
    fireEvent.click(more);
    await waitFor(() => expect(settledCards()).toHaveLength(70));
    expect(count('GET', SETTLED_PATH(60))).toBe(1);
    expect(count('GET', REFUSED_PATH(60))).toBe(0);
    expect(inDialog().queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('opens a picture full size, without choosing a cover', async () => {
    const { onOpenPicture } = await openMarked();
    await waitFor(() => expect(refusedCards()).toHaveLength(2));
    fireEvent.click(within(refusedCards()[1]).getByRole('button', { name: 'Open picture 2' }));
    const [pictures, index, options] = onOpenPicture.mock.calls[0];
    expect(pictures.map((picture) => picture.path)).toEqual(['/r/a.jpg', '/r/b.jpg']);
    expect(index).toBe(1);
    expect(options.canSetCover).toBe(false);

    fireEvent.click(within(settledCards()[0]).getByRole('button', { name: 'Open picture 1' }));
    expect(onOpenPicture.mock.calls[1][0].map((picture) => picture.path)).toEqual(['/s/a.jpg', '/s/b.jpg']);

    // A correction in the view: the names of the card change, and the list of characters loads again
    const lists = count('GET', '/characters/list');
    options.onCharactersChanged('/r/b.jpg', [named(AMIYA)]);
    await waitFor(() => expect(namesOf(refusedCards()[1])).toBe('Amiya'));
    await waitFor(() => expect(count('GET', '/characters/list')).toBe(lists + 1));
  });
});

describe('Marked pictures: No one else', () => {
  it('sends the path with the restore, takes the card away and counts one less', async () => {
    backend.on('POST /characters/more/restore', () => respond({ count: 2, dismissed: 1 }));
    await openMarked();
    await waitFor(() => expect(settledCards()).toHaveLength(2));
    fireEvent.click(within(settledCards()[0]).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(settledCards()).toHaveLength(1));
    expect(backend.of('POST', '/characters/more/restore')[0].body).toEqual({ paths: ['/s/a.jpg'] });
    expect(namesOf(settledCards()[0])).toBe('Midori, Momoi');
    expect(inDialog().getByRole('heading', { name: 'No one else 1' })).toBeTruthy();
    // The other section is untouched
    expect(refusedCards()).toHaveLength(2);
  });

  it('turns the button of that card off while the request runs', async () => {
    const answer = deferred();
    backend.on('POST /characters/more/restore', () => answer.promise);
    await openMarked();
    await waitFor(() => expect(settledCards()).toHaveLength(2));
    fireEvent.click(within(settledCards()[0]).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(within(settledCards()[0]).getByRole('button', { name: 'Undo' }).disabled).toBe(true));
    expect(within(settledCards()[1]).getByRole('button', { name: 'Undo' }).disabled).toBe(false);
    answer.resolve(respond({ count: 2, dismissed: 1 }));
    await waitFor(() => expect(settledCards()).toHaveLength(1));
  });

  it('says why it failed and keeps the card', async () => {
    backend.on('POST /characters/more/restore', () => failure(409, 'unavailable'));
    const { setToast } = await openMarked();
    await waitFor(() => expect(settledCards()).toHaveLength(2));
    fireEvent.click(within(settledCards()[0]).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({
      message: 'Your characters can\'t be saved right now. Try again in a moment.', type: 'error',
    }));
    expect(settledCards()).toHaveLength(2);
    expect(within(settledCards()[0]).getByRole('button', { name: 'Undo' }).disabled).toBe(false);
  });
});

describe('Marked pictures: not this character', () => {
  it('sends the fix with verdict 0, takes the chip away, keeps the card and loads the list again', async () => {
    backend.on('POST /characters/fix', () => respond({ characters: [named(MIDORI)], own: null, maybe: [] }));
    await openMarked();
    await waitFor(() => expect(refusedCards()).toHaveLength(2));
    const lists = count('GET', '/characters/list');
    fireEvent.click(within(refusedCards()[0]).getByRole('button', { name: 'Undo: not Momoi' }));
    await waitFor(() => expect(within(refusedCards()[0]).queryByRole('button', { name: 'Undo: not Momoi' })).toBeNull());
    expect(backend.of('POST', '/characters/fix')[0].body).toEqual({
      record_id: '/r/a.jpg', path: '/r/a.jpg', character_id: 'd:2', verdict: 0,
    });
    expect(refusedCards()).toHaveLength(2);
    expect(within(refusedCards()[0]).getByRole('button', { name: 'Undo: not Amiya' })).toBeTruthy();
    await waitFor(() => expect(count('GET', '/characters/list')).toBe(lists + 1));
  });

  it('takes the card away with its last chip, shows the names the picture has now and counts one less', async () => {
    backend.on('POST /characters/fix', () => respond({ characters: [named(MOMOI), named(AMIYA)], own: null, maybe: [] }));
    await openMarked();
    await waitFor(() => expect(refusedCards()).toHaveLength(2));
    fireEvent.click(within(refusedCards()[1]).getByRole('button', { name: 'Undo: not Amiya' }));
    await waitFor(() => expect(refusedCards()).toHaveLength(1));
    expect(namesOf(refusedCards()[0])).toBe('Midori');
    expect(inDialog().getByRole('heading', { name: 'Not this character 1' })).toBeTruthy();
    expect(backend.of('POST', '/characters/fix')[0].body.path).toBe('/r/b.jpg');
  });

  it('puts back the names a picture got again', async () => {
    backend.on('POST /characters/fix', () => respond({ characters: [named(MIDORI), named(MOMOI)], own: null, maybe: [] }));
    await openMarked();
    await waitFor(() => expect(refusedCards()).toHaveLength(2));
    fireEvent.click(within(refusedCards()[0]).getByRole('button', { name: 'Undo: not Momoi' }));
    await waitFor(() => expect(namesOf(refusedCards()[0])).toBe('Midori, Momoi'));
  });

  it('turns the buttons of that card off while the request runs', async () => {
    const answer = deferred();
    backend.on('POST /characters/fix', () => answer.promise);
    await openMarked();
    await waitFor(() => expect(refusedCards()).toHaveLength(2));
    fireEvent.click(within(refusedCards()[0]).getByRole('button', { name: 'Undo: not Momoi' }));
    await waitFor(() => expect(within(refusedCards()[0]).getByRole('button', { name: 'Undo: not Amiya' }).disabled).toBe(true));
    expect(within(refusedCards()[0]).getByRole('button', { name: 'Undo: not Momoi' }).disabled).toBe(true);
    expect(within(refusedCards()[1]).getByRole('button', { name: 'Undo: not Amiya' }).disabled).toBe(false);
    answer.resolve(respond({ characters: [named(MIDORI)], own: null, maybe: [] }));
    await waitFor(() => expect(within(refusedCards()[0]).queryByRole('button', { name: 'Undo: not Momoi' })).toBeNull());
  });

  it('says why it failed, and keeps the chip and the list as they are', async () => {
    backend.on('POST /characters/fix', () => failure(409, 'unavailable'));
    const { setToast } = await openMarked();
    await waitFor(() => expect(refusedCards()).toHaveLength(2));
    const lists = count('GET', '/characters/list');
    fireEvent.click(within(refusedCards()[0]).getByRole('button', { name: 'Undo: not Momoi' }));
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({
      message: 'Your characters can\'t be saved right now. Try again in a moment.', type: 'error',
    }));
    expect(within(refusedCards()[0]).getByRole('button', { name: 'Undo: not Momoi' }).disabled).toBe(false);
    expect(count('GET', '/characters/list')).toBe(lists);
  });
});

describe('Marked pictures: in Chinese', () => {
  it('shows the page in Chinese', async () => {
    await i18n.changeLanguage('zh-CN');
    renderWindow({ startSection: 'more' });
    fireEvent.click(await inDialog().findByRole('button', { name: '查看已标记的图片' }));
    expect(await inDialog().findByRole('heading', { name: '已标记的图片' })).toBeTruthy();
    expect(await inDialog().findByRole('heading', { name: '没有其他角色 2' })).toBeTruthy();
    expect(inDialog().getByRole('heading', { name: '不是这个角色 2' })).toBeTruthy();
    await waitFor(() => expect(refusedCards()).toHaveLength(2));
    expect(within(refusedCards()[0]).getByRole('button', { name: '撤销：不是 才羽桃井' })).toBeTruthy();
    expect(within(settledCards()[0]).getByRole('button', { name: '撤销' })).toBeTruthy();
    expect(inDialog().getByRole('button', { name: '返回“可能有其他角色”' })).toBeTruthy();
  });
});
