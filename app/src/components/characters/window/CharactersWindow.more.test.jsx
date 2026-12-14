import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import i18n from '../../../i18n';
import { resetBackToCloseForTests } from '../../../hooks/useBackToClose';
import { resetEscapeKeyForTests } from '../../../hooks/useEscapeKey';
import {
  deferred, failure, installCharactersBackend, makeCharacter, makeList, makeMore, makeMorePicture, makeNamed, respond,
} from '../../../test/charactersFixtures';
import { VIEWER, renderWindow } from '../../../test/charactersWindowHarness';

const MIDORI = makeCharacter('d:1', { en: 'Midori', zh: '才羽绿', count: 23 });
const MOMOI = makeNamed('d:2', 'Momoi', '才羽桃井');
const AMIYA = makeNamed('d:3', 'Amiya', '阿米娅');
const KEI = makeNamed('s:aa', null, null, { name: 'Kei', own: true, source: 'user' });

const named = (character) => ({ id: character.id, en: character.en, zh: character.zh, name: null, own: false, source: 'auto' });
const FIRST = () => makeMorePicture('/m/a.jpg', { characters: [named(MIDORI)], maybe: [MOMOI, AMIYA] });
const SECOND = () => makeMorePicture('/m/b.jpg', { characters: [named(MIDORI)] });
const THIRD = () => makeMorePicture('/m/c.jpg', { characters: [KEI], maybe: [MOMOI] });

let backend;

beforeEach(() => {
  localStorage.clear();
  backend = installCharactersBackend({ list: makeList([MIDORI]) });
  backend.more = makeMore([FIRST(), SECOND(), THIRD()], { dismissed: 2 });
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
const cardsOnScreen = () => inDialog().queryAllByTestId('more-card');
const card = (index) => within(cardsOnScreen()[index]);
const count = (method, path) => backend.of(method, path).length;
const MORE = (offset = 0) => `/characters/more?offset=${offset}&limit=60`;
const moreCalls = () => backend.of('GET', MORE(0)).length;
const TAB = 'May show more characters';
const openMore = async () => {
  const view = renderWindow({ startSection: 'more' });
  await inDialog().findByRole('button', { name: 'Open picture 1' });
  return view;
};
// The names of a card, the line above its suggestions
const namesOf = (index) => cardsOnScreen()[index].querySelector('p').textContent;

describe('May show more characters: the tab', () => {
  it('is there for the owner after Unrecognized, and counts the pictures once they are loaded', async () => {
    renderWindow();
    await inDialog().findByRole('button', { name: /^Midori/ });
    const tabs = inDialog().getAllByRole('tab').map((tab) => tab.textContent);
    expect(tabs.slice(0, 4)).toEqual(['All1', 'Your characters0', 'Unrecognized', TAB]);
    expect(count('GET', MORE(0))).toBe(0);
    fireEvent.click(inDialog().getByRole('tab', { name: TAB }));
    await inDialog().findByRole('button', { name: 'Open picture 1' });
    expect(inDialog().getByRole('tab', { name: `${TAB} 3` }).getAttribute('aria-selected')).toBe('true');
  });

  it('is not there for a viewer, nor while the replica is read-only', async () => {
    renderWindow({ session: VIEWER, startSection: 'more' });
    await inDialog().findByRole('button', { name: /^Midori/ });
    expect(inDialog().queryByRole('tab', { name: new RegExp(TAB) })).toBeNull();
    expect(count('GET', MORE(0))).toBe(0);
    cleanup();

    renderWindow({ readOnly: true, startSection: 'more' });
    await inDialog().findByRole('button', { name: /^Midori/ });
    expect(inDialog().queryByRole('tab', { name: new RegExp(TAB) })).toBeNull();
    expect(count('GET', MORE(0))).toBe(0);
  });
});

describe('May show more characters: the page', () => {
  it('shows a spinner first, then the pictures with their names and suggestions', async () => {
    renderWindow({ startSection: 'more' });
    expect(inDialog().getByRole('status').textContent).toBe('Loading the pictures');
    await inDialog().findByRole('button', { name: 'Open picture 1' });
    expect(inDialog().getByText(/^These pictures seem to show more people than VBLIS has named\./).textContent).toBe(
      'These pictures seem to show more people than VBLIS has named. Add the characters you know, or mark a picture as having no one else to name.'
    );
    expect(cardsOnScreen()).toHaveLength(3);
    expect(namesOf(0)).toBe('Midori');
    expect(namesOf(2)).toBe('Kei');
    expect(card(0).getByText('Maybe also:')).toBeTruthy();
    expect(card(0).getByRole('button', { name: 'Momoi' })).toBeTruthy();
    expect(card(0).getByRole('button', { name: 'Amiya' })).toBeTruthy();
    expect(card(1).queryByText('Maybe also:')).toBeNull();
    expect(card(1).queryByRole('button', { name: 'Momoi' })).toBeNull();
    expect(card(2).getByRole('button', { name: 'Momoi' })).toBeTruthy();
    expect(card(1).getByRole('button', { name: 'No one else to name in this picture' }).textContent).toBe('No one else');
    // No sort and no switch of the view: they are for characters
    expect(inDialog().queryByRole('button', { name: /^Sort/ })).toBeNull();
    expect(inDialog().queryByRole('button', { name: 'List' })).toBeNull();
    // Three pictures of three: nothing more to load
    expect(inDialog().queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('says when there is nothing to check, and offers Retry when loading fails', async () => {
    backend.more = makeMore([]);
    renderWindow({ startSection: 'more' });
    expect(await inDialog().findByText(/^Nothing to check right now\./)).toBeTruthy();
    expect(inDialog().queryByText(/marked as having no one else/)).toBeNull();
    cleanup();

    let attempts = 0;
    backend.on(`GET ${MORE(0)}`, () => {
      attempts += 1;
      return attempts === 1 ? failure(500, null) : respond(makeMore([SECOND()]));
    });
    renderWindow({ startSection: 'more' });
    expect((await inDialog().findByRole('alert')).textContent).toContain('Couldn\'t load the pictures.');
    fireEvent.click(inDialog().getByRole('button', { name: 'Retry' }));
    await inDialog().findByRole('button', { name: 'Open picture 1' });
    expect(attempts).toBe(2);
  });

  it('asks again when the section is opened again', async () => {
    renderWindow({ startSection: 'more' });
    await inDialog().findByRole('button', { name: 'Open picture 1' });
    fireEvent.click(inDialog().getByRole('tab', { name: /^All/ }));
    fireEvent.click(inDialog().getByRole('tab', { name: `${TAB} 3` }));
    await waitFor(() => expect(moreCalls()).toBe(2));
  });

  it('is replaced by the characters that match a search', async () => {
    renderWindow({ startSection: 'more' });
    await inDialog().findByRole('button', { name: 'Open picture 1' });
    fireEvent.change(inDialog().getByRole('textbox', { name: 'Find a character or series' }), { target: { value: 'mid' } });
    expect(await inDialog().findByRole('button', { name: /^Midori/ })).toBeTruthy();
    expect(cardsOnScreen()).toHaveLength(0);
  });
});

describe('May show more characters: adding a character', () => {
  const AFTER = { characters: [named(MIDORI), MOMOI], own: null, maybe: [AMIYA] };

  it('sends the picture and the character, updates the card in place, tells it and loads the list but not the page again', async () => {
    backend.on('POST /characters/fix', () => respond(AFTER));
    const { setToast } = await openMore();
    const lists = count('GET', '/characters/list');
    const loads = moreCalls();
    fireEvent.click(card(0).getByRole('button', { name: 'Momoi' }));

    await waitFor(() => expect(namesOf(0)).toBe('Midori, Momoi'));
    expect(backend.of('POST', '/characters/fix')).toHaveLength(1);
    expect(backend.of('POST', '/characters/fix')[0].body).toEqual({
      record_id: '/m/a.jpg', path: '/m/a.jpg', character_id: 'd:2', verdict: 1,
    });
    // The suggestions are the new ones: Momoi is a name now
    expect(card(0).queryByRole('button', { name: 'Momoi' })).toBeNull();
    expect(card(0).getByRole('button', { name: 'Amiya' })).toBeTruthy();
    expect(setToast).toHaveBeenCalledWith({ message: 'Momoi added', type: 'success' });
    await waitFor(() => expect(count('GET', '/characters/list')).toBe(lists + 1));
    // The page is not loaded again: the card stays where it is, and the count of the tab is the same
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(moreCalls()).toBe(loads);
    expect(cardsOnScreen()).toHaveLength(3);
    expect(namesOf(0)).toBe('Midori, Momoi');
    expect(inDialog().getByRole('tab', { name: `${TAB} 3` })).toBeTruthy();
  });

  it('keeps the card with a short line and its No one else button when no suggestion is left', async () => {
    backend.on('POST /characters/fix', () => respond({ characters: [named(MIDORI), MOMOI], own: null, maybe: [] }));
    await openMore();
    fireEvent.click(card(0).getByRole('button', { name: 'Momoi' }));
    await waitFor(() => expect(namesOf(0)).toBe('Midori, Momoi'));
    expect(cardsOnScreen()).toHaveLength(3);
    expect(card(0).queryByText('Maybe also:')).toBeNull();
    expect(card(0).getByText('No more suggestions')).toBeTruthy();
    expect(card(0).getByRole('button', { name: 'No one else to name in this picture' }).disabled).toBe(false);
    expect(moreCalls()).toBe(1);
  });

  it('keeps the old suggestions less the added character when the reply has none', async () => {
    backend.on('POST /characters/fix', () => respond({ characters: [named(MIDORI), MOMOI] }));
    await openMore();
    fireEvent.click(card(0).getByRole('button', { name: 'Momoi' }));
    await waitFor(() => expect(namesOf(0)).toBe('Midori, Momoi'));
    expect(card(0).queryByRole('button', { name: 'Momoi' })).toBeNull();
    expect(card(0).getByRole('button', { name: 'Amiya' })).toBeTruthy();
  });

  it('turns the buttons of that card off while the request runs, and no other', async () => {
    const answer = deferred();
    backend.on('POST /characters/fix', () => answer.promise);
    await openMore();
    fireEvent.click(card(0).getByRole('button', { name: 'Amiya' }));
    await waitFor(() => expect(card(0).getByRole('button', { name: 'Amiya' }).disabled).toBe(true));
    expect(card(0).getByRole('button', { name: 'Momoi' }).disabled).toBe(true);
    expect(card(0).getByRole('button', { name: 'No one else to name in this picture' }).disabled).toBe(true);
    expect(card(2).getByRole('button', { name: 'Momoi' }).disabled).toBe(false);
    answer.resolve(respond({ characters: [named(MIDORI), AMIYA], own: null, maybe: [MOMOI] }));
    await waitFor(() => expect(card(0).getByRole('button', { name: 'Momoi' }).disabled).toBe(false));
    expect(namesOf(0)).toBe('Midori, Amiya');
  });

  it('says why it failed, and leaves the card and the list alone', async () => {
    backend.on('POST /characters/fix', () => failure(409, 'unavailable'));
    const { setToast } = await openMore();
    const lists = count('GET', '/characters/list');
    fireEvent.click(card(0).getByRole('button', { name: 'Momoi' }));
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({
      message: 'Your characters can\'t be saved right now. Try again in a moment.', type: 'error',
    }));
    expect(namesOf(0)).toBe('Midori');
    expect(card(0).getByRole('button', { name: 'Momoi' }).disabled).toBe(false);
    expect(count('GET', '/characters/list')).toBe(lists);
    expect(moreCalls()).toBe(1);
  });
});

describe('May show more characters: no one else', () => {
  it('takes the card away at once, tells it with Undo, and Undo lists it again', async () => {
    backend.on('POST /characters/more/dismiss', () => {
      backend.more = makeMore([FIRST(), THIRD()], { dismissed: 3 });
      return respond({ count: 2, dismissed: 3 });
    });
    const { setToast } = await openMore();
    fireEvent.click(card(1).getByRole('button', { name: 'No one else to name in this picture' }));

    await waitFor(() => expect(cardsOnScreen()).toHaveLength(2));
    expect(backend.of('POST', '/characters/more/dismiss')[0].body).toEqual({ paths: ['/m/b.jpg'] });
    expect(namesOf(1)).toBe('Kei');
    expect(inDialog().getByRole('tab', { name: `${TAB} 2` })).toBeTruthy();
    expect(inDialog().getByText('3 pictures marked as having no one else')).toBeTruthy();
    expect(setToast).toHaveBeenCalledTimes(1);
    const toast = setToast.mock.calls[0][0];
    expect(toast).toMatchObject({ message: 'Marked as having no one else', type: 'success', action: { label: 'Undo' } });

    backend.on('POST /characters/more/restore', () => {
      backend.more = makeMore([FIRST(), SECOND(), THIRD()], { dismissed: 2 });
      return respond({ count: 3, dismissed: 2 });
    });
    const loads = moreCalls();
    await toast.action.onClick();
    expect(backend.of('POST', '/characters/more/restore')[0].body).toEqual({ paths: ['/m/b.jpg'] });
    await waitFor(() => expect(cardsOnScreen()).toHaveLength(3));
    expect(moreCalls()).toBe(loads + 1);
    expect(namesOf(1)).toBe('Midori');
    expect(inDialog().getByText('2 pictures marked as having no one else')).toBeTruthy();
  });

  it('says when Undo failed', async () => {
    backend.on('POST /characters/more/dismiss', () => respond({ count: 2, dismissed: 3 }));
    const { setToast } = await openMore();
    fireEvent.click(card(1).getByRole('button', { name: 'No one else to name in this picture' }));
    await waitFor(() => expect(setToast).toHaveBeenCalledTimes(1));
    backend.on('POST /characters/more/restore', () => failure(409, 'unavailable'));
    await setToast.mock.calls[0][0].action.onClick();
    expect(setToast).toHaveBeenLastCalledWith({
      message: 'Your characters can\'t be saved right now. Try again in a moment.', type: 'error',
    });
  });

  it('keeps the card when the request fails', async () => {
    backend.on('POST /characters/more/dismiss', () => failure(500, null));
    const { setToast } = await openMore();
    fireEvent.click(card(1).getByRole('button', { name: 'No one else to name in this picture' }));
    await waitFor(() => expect(setToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(cardsOnScreen()).toHaveLength(3);
    expect(card(1).getByRole('button', { name: 'No one else to name in this picture' }).disabled).toBe(false);
  });

  it('shows the marked pictures again with one button, and loads again', async () => {
    backend.on('POST /characters/more/restore', () => {
      backend.more = makeMore([FIRST(), SECOND(), THIRD(), makeMorePicture('/m/d.jpg')], { dismissed: 0 });
      return respond({ count: 4, dismissed: 0 });
    });
    await openMore();
    expect(inDialog().getByText('2 pictures marked as having no one else')).toBeTruthy();
    fireEvent.click(inDialog().getByRole('button', { name: 'Show them again' }));
    await waitFor(() => expect(cardsOnScreen()).toHaveLength(4));
    expect(backend.of('POST', '/characters/more/restore')[0].body).toBeUndefined();
    expect(inDialog().queryByRole('button', { name: 'Show them again' })).toBeNull();
    expect(inDialog().getByRole('tab', { name: `${TAB} 4` })).toBeTruthy();
  });

  it('says one picture in the singular, and keeps the row of the marks when nothing is left to check', async () => {
    backend.more = makeMore([], { dismissed: 1 });
    renderWindow({ startSection: 'more' });
    expect(await inDialog().findByText('1 picture marked as having no one else')).toBeTruthy();
    expect(inDialog().getByText(/^Nothing to check right now\./)).toBeTruthy();
    expect(inDialog().getByRole('button', { name: 'Show them again' })).toBeTruthy();
  });

  it('says why showing them again failed, and changes nothing', async () => {
    backend.on('POST /characters/more/restore', () => failure(500, null));
    const { setToast } = await openMore();
    fireEvent.click(inDialog().getByRole('button', { name: 'Show them again' }));
    await waitFor(() => expect(setToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' })));
    expect(cardsOnScreen()).toHaveLength(3);
    expect(moreCalls()).toBe(1);
  });
});

describe('May show more characters: paging and refreshing', () => {
  const MANY = Array.from({ length: 130 }, (_, index) => makeMorePicture(`/m/p${String(index).padStart(3, '0')}.jpg`));
  // Closing the page of the marked pictures loads this page again
  const reloadThroughMarked = async () => {
    fireEvent.click(inDialog().getByRole('button', { name: 'See marked pictures' }));
    fireEvent.click(await inDialog().findByRole('button', { name: 'Back to May show more characters' }));
  };

  beforeEach(() => {
    backend.more = makeMore(MANY);
  });

  it('shows 60 at a time and asks for the next ones with Load more', async () => {
    await openMore();
    expect(cardsOnScreen()).toHaveLength(60);
    expect(inDialog().getByRole('tab', { name: `${TAB} 130` })).toBeTruthy();
    fireEvent.click(inDialog().getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(cardsOnScreen()).toHaveLength(120));
    expect(count('GET', MORE(60))).toBe(1);
    fireEvent.click(inDialog().getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(cardsOnScreen()).toHaveLength(130));
    expect(count('GET', MORE(120))).toBe(1);
    expect(inDialog().queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it('offers Retry when a page does not load, and keeps what is shown', async () => {
    await openMore();
    let attempts = 0;
    backend.on(`GET ${MORE(60)}`, () => {
      attempts += 1;
      return attempts === 1 ? failure(500, null) : respond({ ...backend.more, pictures: MANY.slice(60, 120) });
    });
    fireEvent.click(inDialog().getByRole('button', { name: 'Load more' }));
    expect(await inDialog().findByRole('alert')).toBeTruthy();
    expect(cardsOnScreen()).toHaveLength(60);
    fireEvent.click(inDialog().getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(cardsOnScreen()).toHaveLength(120));
  });

  it('asks again for as many pictures as are shown when the page is loaded again, and keeps the grid meanwhile', async () => {
    await openMore();
    fireEvent.click(inDialog().getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(cardsOnScreen()).toHaveLength(120));

    const first = deferred();
    backend.on(`GET ${MORE(0)}`, () => first.promise);
    const fresh = MANY.slice(1);
    await reloadThroughMarked();

    await waitFor(() => expect(backend.of('GET', MORE(0))).toHaveLength(2));
    expect(cardsOnScreen()).toHaveLength(120);
    expect(inDialog().getByRole('button', { name: 'Open picture 1' })).toBeTruthy();
    backend.on(`GET ${MORE(60)}`, () => respond({ count: 129, dismissed: 0, pictures: fresh.slice(60, 120) }));
    first.resolve(respond({ count: 129, dismissed: 0, pictures: fresh.slice(0, 60) }));
    await waitFor(() => expect(inDialog().getByRole('tab', { name: `${TAB} 129` })).toBeTruthy());
    expect(cardsOnScreen()).toHaveLength(120);
    expect(cardsOnScreen()[0].querySelector('button').getAttribute('aria-label')).toBe('Open picture 1');
  });

  it('drops the answer of a page that was asked for before the grid was replaced', async () => {
    await openMore();
    const late = deferred();
    backend.on(`GET ${MORE(60)}`, () => late.promise);
    fireEvent.click(inDialog().getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(count('GET', MORE(60))).toBe(1));
    backend.on(`GET ${MORE(60)}`, () => respond({ ...backend.more, pictures: MANY.slice(60, 120) }));
    backend.more = makeMore(MANY.slice(0, 10));
    await reloadThroughMarked();
    await waitFor(() => expect(cardsOnScreen()).toHaveLength(10));
    late.resolve(respond({ count: 130, dismissed: 0, pictures: MANY.slice(60, 120) }));
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(cardsOnScreen()).toHaveLength(10);
  });
});

describe('May show more characters: the full-size view', () => {
  const openFirst = async () => {
    const view = await openMore();
    fireEvent.click(inDialog().getByRole('button', { name: 'Open picture 1' }));
    return { ...view, options: view.onOpenPicture.mock.calls[0][2] };
  };

  it('opens a picture over the window with the pictures loaded', async () => {
    const { onOpenPicture } = await openMore();
    fireEvent.click(inDialog().getByRole('button', { name: 'Open picture 2' }));
    expect(onOpenPicture).toHaveBeenCalledTimes(1);
    const [pictures, index, options] = onOpenPicture.mock.calls[0];
    expect(pictures.map((picture) => picture.path)).toEqual(['/m/a.jpg', '/m/b.jpg', '/m/c.jpg']);
    expect(index).toBe(1);
    expect(options.canSetCover).toBe(false);
  });

  it('changes the card in place after a correction in it, with the suggestions it answers, and loads the list only', async () => {
    const { options } = await openFirst();
    const lists = count('GET', '/characters/list');
    const loads = moreCalls();
    options.onCharactersChanged('/m/a.jpg', [named(MIDORI), MOMOI], [AMIYA]);
    await waitFor(() => expect(namesOf(0)).toBe('Midori, Momoi'));
    expect(card(0).queryByRole('button', { name: 'Momoi' })).toBeNull();
    expect(card(0).getByRole('button', { name: 'Amiya' })).toBeTruthy();
    await waitFor(() => expect(count('GET', '/characters/list')).toBe(lists + 1));
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(moreCalls()).toBe(loads);
    expect(cardsOnScreen()).toHaveLength(3);
    expect(namesOf(1)).toBe('Midori');
  });

  it('shows the line for no suggestions when the picture has none left, and keeps the card', async () => {
    const { options } = await openFirst();
    options.onCharactersChanged('/m/a.jpg', [named(MIDORI), MOMOI, AMIYA], []);
    await waitFor(() => expect(card(0).getByText('No more suggestions')).toBeTruthy());
    expect(cardsOnScreen()).toHaveLength(3);
    expect(card(0).getByRole('button', { name: 'No one else to name in this picture' })).toBeTruthy();
  });

  it('keeps the old suggestions the picture does not have yet when the view answers none', async () => {
    const { options } = await openFirst();
    options.onCharactersChanged('/m/a.jpg', [named(MIDORI), MOMOI]);
    await waitFor(() => expect(namesOf(0)).toBe('Midori, Momoi'));
    expect(card(0).queryByRole('button', { name: 'Momoi' })).toBeNull();
    expect(card(0).getByRole('button', { name: 'Amiya' })).toBeTruthy();
  });

  it('loads the page again when the view tells no characters', async () => {
    const { options } = await openFirst();
    const loads = moreCalls();
    options.onCharactersChanged();
    await waitFor(() => expect(moreCalls()).toBe(loads + 1));
  });
});

describe('May show more characters: the cards in a row', () => {
  it('fill the height of the row, with the suggestions taking what is free and the button at the bottom', async () => {
    await openMore();
    // One suggestion, two, and none: the same classes, so that the buttons of a row are level (jsdom has no layout)
    for (const index of [0, 1, 2]) {
      const root = cardsOnScreen()[index];
      expect(root.className.split(/\s+/)).toContain('h-full');
      expect(within(root).getByTestId('more-suggestions').className.split(/\s+/)).toContain('flex-1');
      expect(within(root).getByRole('button', { name: 'No one else to name in this picture' }).className.split(/\s+/)).toContain('mt-auto');
    }
  });
});

describe('May show more characters: the row of the marks', () => {
  it('sits at the top, above the intro and the cards, so it is found without scrolling', async () => {
    backend.more = makeMore([SECOND()], { dismissed: 2 });
    renderWindow({ startSection: 'more' });
    const marks = await inDialog().findByTestId('more-marks');
    const intro = inDialog().getByText(/^These pictures seem to show more people/);
    const firstCard = inDialog().getAllByTestId('more-card')[0];
    expect(marks.compareDocumentPosition(intro) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(marks.compareDocumentPosition(firstCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(marks).getByText('2 pictures marked as having no one else')).toBeTruthy();
    expect(within(marks).getByRole('button', { name: 'See marked pictures' })).toBeTruthy();
    expect(within(marks).getByRole('button', { name: 'Show them again' })).toBeTruthy();
  });

  it('always has the button for the marked pictures, with the count and Show them again only when there are some', async () => {
    backend.more = makeMore([SECOND()], { dismissed: 0 });
    renderWindow({ startSection: 'more' });
    expect(await inDialog().findByRole('button', { name: 'See marked pictures' })).toBeTruthy();
    expect(inDialog().queryByText(/marked as having no one else/)).toBeNull();
    expect(inDialog().queryByRole('button', { name: 'Show them again' })).toBeNull();
    cleanup();

    backend.more = makeMore([SECOND()], { dismissed: 2 });
    renderWindow({ startSection: 'more' });
    expect(await inDialog().findByRole('button', { name: 'See marked pictures' })).toBeTruthy();
    expect(inDialog().getByText('2 pictures marked as having no one else')).toBeTruthy();
    expect(inDialog().getByRole('button', { name: 'Show them again' })).toBeTruthy();
  });

  it('is there when there is nothing to check', async () => {
    backend.more = makeMore([], { dismissed: 0 });
    renderWindow({ startSection: 'more' });
    expect(await inDialog().findByText(/^Nothing to check right now\./)).toBeTruthy();
    expect(inDialog().getByRole('button', { name: 'See marked pictures' })).toBeTruthy();
  });
});

describe('May show more characters: in Chinese', () => {
  it('shows the tab, the sentences and the names in Chinese', async () => {
    await i18n.changeLanguage('zh-CN');
    const { setToast } = renderWindow({ startSection: 'more' });
    await inDialog().findByRole('button', { name: '打开图片 1' });
    expect(inDialog().getByRole('tab', { name: '可能有其他角色 3' })).toBeTruthy();
    expect(inDialog().getByText('这些图片中的人物似乎比已识别的角色多。你可以添加认识的角色，或将图片标记为没有其他角色。')).toBeTruthy();
    expect(namesOf(0)).toBe('才羽绿');
    expect(card(0).getAllByText('可能还有：')).toHaveLength(1);
    expect(card(0).getByRole('button', { name: '才羽桃井' })).toBeTruthy();
    expect(card(0).getByRole('button', { name: '这张图片中没有其他可命名的角色' }).textContent).toBe('没有其他角色');
    expect(inDialog().getByText('已标记 2 张图片没有其他角色')).toBeTruthy();
    expect(inDialog().getByRole('button', { name: '重新显示' })).toBeTruthy();
    expect(inDialog().getByRole('button', { name: '查看已标记的图片' })).toBeTruthy();

    backend.on('POST /characters/fix', () => respond({ characters: [named(MIDORI), MOMOI], own: null, maybe: [] }));
    fireEvent.click(card(0).getByRole('button', { name: '才羽桃井' }));
    await waitFor(() => expect(setToast).toHaveBeenCalledWith({ message: '已添加 才羽桃井', type: 'success' }));
    expect(namesOf(0)).toBe('才羽绿, 才羽桃井');
    expect(card(0).getByText('没有更多建议')).toBeTruthy();
  });

  it('says there is nothing to check in Chinese', async () => {
    await i18n.changeLanguage('zh-CN');
    backend.more = makeMore([]);
    renderWindow({ startSection: 'more' });
    expect(await inDialog().findByText('目前没有需要检查的图片。已命名的图片中人物多于已识别的角色时，会显示在这里。')).toBeTruthy();
  });
});
