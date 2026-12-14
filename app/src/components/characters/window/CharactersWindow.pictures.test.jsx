import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { resetBackToCloseForTests } from '../../../hooks/useBackToClose';
import { resetEscapeKeyForTests } from '../../../hooks/useEscapeKey';
import {
  deferred, failure, installCharactersBackend, makeCharacter, makeList, makePicture, picturesPage, respond,
} from '../../../test/charactersFixtures';
import { VIEWER, renderWindow } from '../../../test/charactersWindowHarness';

// The belt of pictures in the details panel and the page of all pictures: what they ask, show and hand to the app.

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

const SERIES = [{ id: 'blue_archive', en: 'Blue Archive', zh: '蔚蓝档案', own: false }];
const pictures = (count, id) => Array.from({ length: count }, (_, index) => makePicture(`/pictures/${id}-${index}.jpg`));
const coverOf = (list) => ({ path: list[0].path, media_type: 'image', timestamp_seconds: null });

const MIDORI_PICTURES = pictures(130, 'midori');
const MIDORI = makeCharacter('d:1', {
  en: 'Midori', zh: '才羽绿', count: 130, series: ['blue_archive'], preview: coverOf(MIDORI_PICTURES),
});
const SMALL_PICTURES = pictures(3, 'small');
const SMALL = makeCharacter('d:2', { en: 'Small', count: 3, preview: coverOf(SMALL_PICTURES) });
const ONE_PICTURES = pictures(1, 'one');
const ONE = makeCharacter('d:3', { en: 'Single', count: 1, preview: coverOf(ONE_PICTURES) });

const PICTURES_OF_MIDORI = '/characters/d%3A1/pictures?offset=0&limit=20';
const COVER_OF_MIDORI = '/characters/d%3A1/cover';

let backend;
let observers;

beforeEach(() => {
  localStorage.clear();
  backend = installCharactersBackend({ list: makeList([MIDORI, SMALL, ONE], { series: SERIES }) });
  backend.pictures['d:1'] = MIDORI_PICTURES;
  backend.pictures['d:2'] = SMALL_PICTURES;
  backend.pictures['d:3'] = ONE_PICTURES;
  // The grid asks for more when its sentinel comes near; a test says when
  observers = [];
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) {
      this.callback = callback;
      this.disconnected = false;
      observers.push(this);
    }

    observe() {}

    disconnect() { this.disconnected = true; }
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
const belt = () => inPanel().getByRole('group', { name: /Pictures of this character/ });
const places = () => within(belt()).getAllByTestId('belt-place');
const middle = () => places().find((place) => place.dataset.place === '0');
const srcOf = (element) => element.querySelector('img')?.getAttribute('src') ?? '';
const reloads = () => backend.of('GET', '/characters/list').length;
const listCalls = () => backend.calls.filter((call) => call.path.startsWith('/characters/d%3A1/pictures'));

const openDetails = async (name) => {
  fireEvent.click(await inDialog().findByRole('button', { name: `Details of ${name}` }));
  return panel();
};
const openBelt = async (name = 'Midori') => {
  await openDetails(name);
  await waitFor(() => expect(inPanel().queryByRole('status')).toBeNull());
};
// Every observer that watches a sentinel now reports that it is in view
const scrollToEnd = async () => {
  await act(async () => {
    observers.filter((observer) => !observer.disconnected).forEach((observer) => observer.callback([{ isIntersecting: true }]));
  });
};

describe('the belt of pictures in the details panel', () => {
  it('asks for the best 20, and shows "N / M" with the first one in the middle', async () => {
    renderWindow();
    await openBelt();
    expect(backend.of('GET', PICTURES_OF_MIDORI)).toHaveLength(1);
    expect(inPanel().getByText('1 / 20')).toBeTruthy();
    expect(srcOf(middle())).toContain('midori-0.jpg');
    // Two places on each side are drawn: the second ones are hidden, so they slide in
    expect(places()).toHaveLength(3);
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    expect(places()).toHaveLength(4);
  });

  it('has the geometry of the design: the middle large, neighbours at 0.8 and dimmed by opacity, far ones hidden', async () => {
    renderWindow();
    await openBelt();
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    const byDistance = Object.fromEntries(places().map((place) => [place.dataset.place, place]));
    expect(Object.keys(byDistance).sort()).toEqual(['-1', '-2', '0', '1', '2']);
    expect(byDistance['0'].style.transform).toBe('translateX(calc(-50% + 0px)) scale(1)');
    expect(byDistance['1'].style.transform).toBe('translateX(calc(-50% + 112px)) scale(0.8)');
    expect(byDistance['-1'].style.transform).toBe('translateX(calc(-50% + -112px)) scale(0.8)');
    expect(byDistance['2'].style.transform).toBe('translateX(calc(-50% + 202px)) scale(0.66)');
    expect(byDistance['-2'].style.opacity).toBe('0');
    expect(byDistance['1'].style.opacity).toBe('1');
    // The dimming is the opacity of the inner wrapper, which is rounded as well; no bg-* layer on top
    const inner = byDistance['1'].firstElementChild;
    expect(inner.className).toContain('opacity-50');
    expect(inner.className).toContain('rounded-[inherit]');
    expect(byDistance['0'].firstElementChild.className).not.toContain('opacity-50');
    expect(byDistance['1'].innerHTML).not.toMatch(/bg-black/);
    // overflow: clip, not hidden
    expect(belt().className).toContain('overflow-clip');
    expect(belt().className).not.toContain('overflow-hidden');
    // Every place is a button, whatever its position
    expect(places().every((place) => place.tagName === 'BUTTON')).toBe(true);
  });

  it('moves with the arrows, with the arrow keys, and stops at both ends', async () => {
    renderWindow();
    await openBelt();
    expect(inPanel().queryByRole('button', { name: 'Previous picture' })).toBeNull();
    fireEvent.click(inPanel().getByRole('button', { name: 'Next picture' }));
    expect(inPanel().getByText('2 / 20')).toBeTruthy();
    expect(srcOf(middle())).toContain('midori-1.jpg');
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    expect(inPanel().getByText('3 / 20')).toBeTruthy();
    fireEvent.keyDown(belt(), { key: 'ArrowLeft' });
    fireEvent.click(inPanel().getByRole('button', { name: 'Previous picture' }));
    expect(inPanel().getByText('1 / 20')).toBeTruthy();
    fireEvent.keyDown(belt(), { key: 'ArrowLeft' });
    expect(inPanel().getByText('1 / 20')).toBeTruthy();
  });

  it('moves to a neighbour that is clicked, and opens the middle one full size with the pictures of the belt', async () => {
    const { onOpenPicture } = renderWindow();
    await openBelt();
    fireEvent.click(places().find((place) => place.dataset.place === '1'));
    expect(inPanel().getByText('2 / 20')).toBeTruthy();
    expect(onOpenPicture).not.toHaveBeenCalled();

    fireEvent.click(middle());
    expect(onOpenPicture).toHaveBeenCalledTimes(1);
    const [items, index, options] = onOpenPicture.mock.calls[0];
    expect(items).toHaveLength(20);
    expect(items[0].path).toBe('/pictures/midori-0.jpg');
    expect(index).toBe(1);
    expect(options.canSetCover).toBe(true);
    expect(options.isCover(items[0])).toBe(true);
    expect(options.isCover(items[1])).toBe(false);
  });

  it('opens the middle one with Enter', async () => {
    const { onOpenPicture } = renderWindow();
    await openBelt();
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    fireEvent.keyDown(belt(), { key: 'Enter' });
    expect(onOpenPicture).toHaveBeenCalledTimes(1);
    expect(onOpenPicture.mock.calls[0][1]).toBe(1);
  });

  it('moves on a swipe of more than 40 px, and the click that ends it opens nothing', async () => {
    const { onOpenPicture } = renderWindow();
    await openBelt();
    fireEvent.pointerDown(belt(), { clientX: 200 });
    fireEvent.pointerUp(belt(), { clientX: 120 });
    expect(inPanel().getByText('2 / 20')).toBeTruthy();
    fireEvent.click(middle());
    expect(onOpenPicture).not.toHaveBeenCalled();
    // A short move is no swipe
    fireEvent.pointerDown(belt(), { clientX: 200 });
    fireEvent.pointerUp(belt(), { clientX: 170 });
    expect(inPanel().getByText('2 / 20')).toBeTruthy();
    // Swiping right goes back
    fireEvent.pointerDown(belt(), { clientX: 100 });
    fireEvent.pointerUp(belt(), { clientX: 190 });
    expect(inPanel().getByText('1 / 20')).toBeTruthy();
    // The click that ends this swipe is swallowed too; the next one opens
    fireEvent.click(middle());
    expect(onOpenPicture).not.toHaveBeenCalled();
    fireEvent.click(middle());
    expect(onOpenPicture).toHaveBeenCalledTimes(1);
  });

  it('shows the character\'s preview in the middle while the pictures load, and says so', async () => {
    const late = deferred();
    backend.on(`GET ${PICTURES_OF_MIDORI}`, () => late.promise);
    renderWindow();
    await openDetails('Midori');
    expect(inPanel().getByRole('status').textContent).toBe('Loading the pictures');
    expect(places()).toHaveLength(1);
    expect(srcOf(middle())).toContain('midori-0.jpg');
    await act(async () => late.resolve(respond({
      available: true, id: 'd:1', count: 130, offset: 0, next_offset: 20, results: MIDORI_PICTURES.slice(0, 20),
    })));
    expect(inPanel().getByText('1 / 20')).toBeTruthy();
    expect(inPanel().queryByRole('status')).toBeNull();
  });

  it('says when the pictures cannot be loaded, keeps the preview and tries again on Retry', async () => {
    backend.on(`GET ${PICTURES_OF_MIDORI}`, () => failure(500, null));
    renderWindow();
    await openDetails('Midori');
    expect((await inPanel().findByRole('alert')).textContent).toContain('Couldn\'t load the pictures.');
    expect(srcOf(middle())).toContain('midori-0.jpg');
    expect(inPanel().queryByText(/ \/ /)).toBeNull();

    backend.on(`GET ${PICTURES_OF_MIDORI}`, () => respond({
      available: true, id: 'd:1', count: 130, offset: 0, next_offset: 20, results: MIDORI_PICTURES.slice(0, 20),
    }));
    fireEvent.click(inPanel().getByRole('button', { name: 'Retry' }));
    expect(await inPanel().findByText('1 / 20')).toBeTruthy();
    expect(backend.of('GET', PICTURES_OF_MIDORI)).toHaveLength(2);
  });

  it('puts "All N pictures" in the last place when there are more than the belt holds, and it opens the page', async () => {
    renderWindow();
    await openBelt();
    for (let step = 0; step < 19; step += 1) fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    expect(inPanel().getByText('20 / 20')).toBeTruthy();
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    // On the tile: no "N / M", no cover button, and the tile says what it opens
    expect(inPanel().queryByText('20 / 20')).toBeNull();
    expect(inPanel().queryByRole('button', { name: 'Use as cover' })).toBeNull();
    expect(middle().textContent).toBe('All 130 pictures');
    expect(middle().querySelectorAll('img')).toHaveLength(4);
    expect(inPanel().queryByRole('button', { name: 'Next picture' })).toBeNull();

    fireEvent.click(middle());
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(await inDialog().findByRole('button', { name: 'Open picture 1' })).toBeTruthy();
  });

  it('has no tile for a character whose pictures all fit', async () => {
    renderWindow();
    await openBelt('Small');
    expect(inPanel().getByText('1 / 3')).toBeTruthy();
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    expect(inPanel().getByText('3 / 3')).toBeTruthy();
    expect(inPanel().queryByRole('button', { name: 'Next picture' })).toBeNull();
  });

  it('has an "All N pictures" button under "Add to the search", which opens the page', async () => {
    renderWindow();
    await openBelt();
    const buttons = inPanel().getAllByRole('button').map((button) => button.textContent);
    expect(buttons.indexOf('All 130 pictures')).toBe(buttons.indexOf('Add to the search') + 1);
    fireEvent.click(inPanel().getByRole('button', { name: 'All 130 pictures' }));
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(await inDialog().findByRole('button', { name: 'Open picture 1' })).toBeTruthy();
  });

  it('hides "N / M" and the button for a character with one picture', async () => {
    renderWindow();
    await openDetails('Single');
    await waitFor(() => expect(backend.of('GET', '/characters/d%3A3/pictures?offset=0&limit=20')).toHaveLength(1));
    expect(places()).toHaveLength(1);
    expect(srcOf(middle())).toContain('one-0.jpg');
    expect(inPanel().queryByText(/ \/ /)).toBeNull();
    expect(inPanel().queryByRole('button', { name: /^All / })).toBeNull();
    expect(inPanel().queryByRole('button', { name: 'Use as cover' })).toBeNull();
    expect(inPanel().queryByRole('button', { name: 'Next picture' })).toBeNull();
  });

  it('asks for nothing for a character without a picture, and shows the icon', async () => {
    backend.list = makeList([makeCharacter('d:9', { en: 'Nobody', count: 0, preview: null })]);
    renderWindow();
    await openDetails('Nobody');
    expect(inPanel().getByTestId('character-no-picture')).toBeTruthy();
    expect(backend.calls.some((call) => call.path.includes('/pictures'))).toBe(false);
  });
});

describe('the cover', () => {
  it('shows the mark on the cover and "Use as cover" on another picture', async () => {
    renderWindow();
    await openBelt();
    expect(inPanel().queryByRole('button', { name: 'Use as cover' })).toBeNull();
    expect(inPanel().getByText('Cover')).toBeTruthy();
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    expect(inPanel().getByRole('button', { name: 'Use as cover' })).toBeTruthy();
    expect(inPanel().queryByText('Cover')).toBeNull();
  });

  it('sends the choice, loads the list again, shows the mark at once, and moves nothing on the belt', async () => {
    backend.on(`POST ${COVER_OF_MIDORI}`, () => respond({ preview: { path: '/pictures/midori-1.jpg', media_type: 'image', timestamp_seconds: null } }));
    renderWindow();
    await openBelt();
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    const before = reloads();
    fireEvent.click(inPanel().getByRole('button', { name: 'Use as cover' }));
    await waitFor(() => expect(backend.of('POST', COVER_OF_MIDORI)).toHaveLength(1));
    expect(backend.of('POST', COVER_OF_MIDORI)[0].body).toEqual({ path: '/pictures/midori-1.jpg', timestamp_seconds: null });
    await waitFor(() => expect(inPanel().getByText('Cover')).toBeTruthy());
    expect(inPanel().queryByRole('button', { name: 'Use as cover' })).toBeNull();
    await waitFor(() => expect(reloads()).toBe(before + 1));
    // The order of the belt stays while the panel is open
    expect(inPanel().getByText('2 / 20')).toBeTruthy();
    expect(srcOf(middle())).toContain('midori-1.jpg');
    expect(backend.of('GET', PICTURES_OF_MIDORI)).toHaveLength(1);
    // The old cover is a picture like any other now
    fireEvent.keyDown(belt(), { key: 'ArrowLeft' });
    expect(inPanel().getByRole('button', { name: 'Use as cover' })).toBeTruthy();
  });

  it('sends the time of a video, and counts the same frame (within 0.01 s) as the cover', async () => {
    const frames = [
      makePicture('/videos/a.mp4', { media_type: 'video', timestamp_seconds: 4.2, id: 'v1' }),
      makePicture('/videos/b.mp4', { media_type: 'video', timestamp_seconds: 10, id: 'v2' }),
    ];
    backend.list = makeList([makeCharacter('d:4', {
      en: 'Clip', count: 2, preview: { path: '/videos/a.mp4', media_type: 'video', timestamp_seconds: 4.205 },
    })]);
    backend.pictures['d:4'] = frames;
    backend.on('POST /characters/d%3A4/cover', () => respond({ preview: { path: '/videos/b.mp4', media_type: 'video', timestamp_seconds: 10 } }));
    renderWindow();
    await openBelt('Clip');
    expect(inPanel().getByText('Cover')).toBeTruthy();
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    fireEvent.click(inPanel().getByRole('button', { name: 'Use as cover' }));
    await waitFor(() => expect(backend.of('POST', '/characters/d%3A4/cover')).toHaveLength(1));
    expect(backend.of('POST', '/characters/d%3A4/cover')[0].body).toEqual({ path: '/videos/b.mp4', timestamp_seconds: 10 });
  });

  it('says why it failed and keeps the button', async () => {
    backend.on(`POST ${COVER_OF_MIDORI}`, () => failure(422, 'invalid', 'That picture is not one of the character\'s files.'));
    renderWindow();
    await openBelt();
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    const before = reloads();
    fireEvent.click(inPanel().getByRole('button', { name: 'Use as cover' }));
    expect((await inPanel().findByRole('alert')).textContent).toContain('not one of the character');
    expect(inPanel().getByRole('button', { name: 'Use as cover' })).toBeTruthy();
    expect(reloads()).toBe(before);
  });

  it('offers no cover to a viewer, on the belt or in the full-size view', async () => {
    const { onOpenPicture } = renderWindow({ session: VIEWER });
    await openBelt();
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    expect(inPanel().getByText('2 / 20')).toBeTruthy();
    expect(inPanel().queryByRole('button', { name: 'Use as cover' })).toBeNull();
    expect(inPanel().queryByText('Cover')).toBeNull();
    fireEvent.click(middle());
    expect(onOpenPicture.mock.calls[0][2].canSetCover).toBe(false);
  });

  it('offers no cover on a read-only copy', async () => {
    renderWindow({ readOnly: true });
    await openBelt();
    fireEvent.keyDown(belt(), { key: 'ArrowRight' });
    expect(inPanel().queryByRole('button', { name: 'Use as cover' })).toBeNull();
  });

  it('answers the full-size view: true when it worked, a toast and false when it did not', async () => {
    backend.on(`POST ${COVER_OF_MIDORI}`, () => respond({ preview: null }));
    const { onOpenPicture, setToast } = renderWindow();
    await openBelt();
    fireEvent.click(middle());
    const options = onOpenPicture.mock.calls[0][2];
    const items = onOpenPicture.mock.calls[0][0];
    let done;
    await act(async () => { done = await options.onSetCover(items[3]); });
    expect(done).toBe(true);
    expect(options.isCover(items[3])).toBe(true);
    expect(options.isCover(items[0])).toBe(false);

    backend.on(`POST ${COVER_OF_MIDORI}`, () => failure(409, 'not_ready'));
    await act(async () => { done = await options.onSetCover(items[4]); });
    expect(done).toBe(false);
    expect(setToast).toHaveBeenCalledWith({ message: 'Finding characters isn\'t ready yet. Try again in a moment.', type: 'error' });
  });

  it('moves the belt to the picture last seen in the full-size view, and loads the list again after a correction', async () => {
    const { onOpenPicture } = renderWindow();
    await openBelt();
    fireEvent.click(middle());
    const [items, , options] = onOpenPicture.mock.calls[0];
    act(() => { options.onClosed(items[6]); });
    expect(inPanel().getByText('7 / 20')).toBeTruthy();
    // A picture that is not on the belt changes nothing
    act(() => { options.onClosed(makePicture('/pictures/elsewhere.jpg')); });
    expect(inPanel().getByText('7 / 20')).toBeTruthy();

    const before = reloads();
    act(() => { options.onCharactersChanged(); });
    await waitFor(() => expect(reloads()).toBe(before + 1));
  });

  describe('when the characters of a picture are corrected in the full-size view', () => {
    const CHECK = '/characters/d%3A1/pictures?offset=0&limit=200';
    // Midori with `list` as its pictures (the cover is still the first picture of the library)
    const setMidori = (list) => {
      backend.pictures['d:1'] = list;
      backend.list = makeList(
        [{ ...MIDORI, count: list.length }, SMALL, ONE],
        { series: SERIES }
      );
    };
    const without = (...indexes) => MIDORI_PICTURES.filter((_, index) => !indexes.includes(index));
    // Opens the full-size view on the fourth picture of the belt; `changed()` is what the app calls when the user
    // corrected the characters of a picture in it
    const openFourth = async () => {
      const window = renderWindow();
      await openBelt();
      for (let step = 0; step < 3; step += 1) fireEvent.keyDown(belt(), { key: 'ArrowRight' });
      fireEvent.click(middle());
      const [items, , options] = window.onOpenPicture.mock.calls[0];
      return { ...window, items, options, changed: () => act(() => { options.onCharactersChanged(); }) };
    };
    const neighbour = (distance) => places().find((place) => place.dataset.place === String(distance));
    const gotBack = (count) => waitFor(() => expect(backend.of('GET', CHECK)).toHaveLength(count));

    it('puts the next picture in the place of the middle one that left, with no loading in between', async () => {
      const { changed, options, items } = await openFourth();
      expect(inPanel().getByText('4 / 20')).toBeTruthy();
      expect(srcOf(middle())).toContain('midori-3.jpg');
      const held = deferred();
      backend.on(`GET ${CHECK}`, () => held.promise);
      setMidori(without(3));
      changed();
      await gotBack(1);
      // Not answered yet: the belt is as it was
      expect(inPanel().getByText('4 / 20')).toBeTruthy();
      expect(inPanel().queryByRole('status')).toBeNull();
      await act(async () => { held.resolve(respond({ ...picturesPage(without(3), 0, 200), id: 'd:1' })); });
      expect(inPanel().getByText('4 / 19')).toBeTruthy();
      expect(srcOf(middle())).toContain('midori-4.jpg');
      expect(srcOf(neighbour(-1))).toContain('midori-2.jpg');
      expect(inPanel().queryByRole('status')).toBeNull();
      // The full-size view closes on a picture it knew by its old place: the belt looks for it as it is now
      act(() => { options.onClosed(items[5]); });
      expect(inPanel().getByText('5 / 19')).toBeTruthy();
      expect(srcOf(middle())).toContain('midori-5.jpg');
      // The end of the belt follows: 19 pictures, then the tile, which says how many the character has now
      for (let step = 0; step < 14; step += 1) fireEvent.keyDown(belt(), { key: 'ArrowRight' });
      expect(inPanel().getByText('19 / 19')).toBeTruthy();
      fireEvent.keyDown(belt(), { key: 'ArrowRight' });
      await waitFor(() => expect(middle().textContent).toBe('All 129 pictures'));
      expect(inPanel().getByText(/^129 pictures/)).toBeTruthy();
    });

    it('keeps the middle picture when one before it left', async () => {
      const { changed } = await openFourth();
      setMidori(without(1));
      changed();
      await waitFor(() => expect(inPanel().getByText('3 / 19')).toBeTruthy());
      expect(srcOf(middle())).toContain('midori-3.jpg');
      expect(srcOf(neighbour(-1))).toContain('midori-2.jpg');
      expect(srcOf(neighbour(-2))).toContain('midori-0.jpg');
      expect(srcOf(neighbour(1))).toContain('midori-4.jpg');
    });

    it('stays on the tile, and drops the tile when nothing more is left than the belt holds', async () => {
      const { changed } = await openFourth();
      for (let step = 0; step < 16; step += 1) fireEvent.keyDown(belt(), { key: 'ArrowRight' });
      expect(inPanel().getByText('20 / 20')).toBeTruthy();
      fireEvent.keyDown(belt(), { key: 'ArrowRight' });
      expect(middle().textContent).toBe('All 130 pictures');
      setMidori(without(0));
      changed();
      await waitFor(() => expect(middle().textContent).toBe('All 129 pictures'));
      expect(middle().querySelectorAll('img')).toHaveLength(4);
      // What is left of the character is all on the belt: no tile any more
      setMidori(MIDORI_PICTURES.slice(2, 20));
      changed();
      await gotBack(2);
      await waitFor(() => expect(inPanel().getByText('18 / 18')).toBeTruthy());
      expect(places().some((place) => place.textContent.startsWith('All '))).toBe(false);
      expect(srcOf(middle())).toContain('midori-19.jpg');
    });

    it('does not put a picture that was added on the belt, nor change the order of the others', async () => {
      const { changed } = await openFourth();
      const added = makePicture('/pictures/midori-new.jpg');
      setMidori([MIDORI_PICTURES[0], added, ...MIDORI_PICTURES.slice(1)]);
      changed();
      await gotBack(1);
      await act(async () => {});
      expect(inPanel().getByText('4 / 20')).toBeTruthy();
      expect(srcOf(middle())).toContain('midori-3.jpg');
      // A picture left in the same correction: the added one still is not on the belt
      setMidori([MIDORI_PICTURES[0], added, ...without(0, 3)]);
      changed();
      await gotBack(2);
      await waitFor(() => expect(inPanel().getByText('4 / 19')).toBeTruthy());
      expect(srcOf(middle())).toContain('midori-4.jpg');
      expect(belt().innerHTML).not.toContain('midori-new');
    });

    it('keeps the belt as it is when the pictures cannot be asked for again', async () => {
      const { changed } = await openFourth();
      backend.on(`GET ${CHECK}`, () => failure(500, null));
      setMidori(without(3));
      changed();
      await gotBack(1);
      await act(async () => {});
      expect(inPanel().getByText('4 / 20')).toBeTruthy();
      expect(srcOf(middle())).toContain('midori-3.jpg');
      expect(inPanel().queryByRole('alert')).toBeNull();
      expect(inPanel().queryByRole('status')).toBeNull();
    });

    it('ignores the new answer when the panel was closed meanwhile', async () => {
      const { changed } = await openFourth();
      const held = deferred();
      backend.on(`GET ${CHECK}`, () => held.promise);
      setMidori(without(3));
      changed();
      await gotBack(1);
      fireEvent.click(inPanel().getByRole('button', { name: 'Back' }));
      expect(screen.queryByRole('complementary')).toBeNull();
      await act(async () => { held.resolve(respond({ ...picturesPage(without(3), 0, 200), id: 'd:1' })); });
      expect(screen.queryByRole('complementary')).toBeNull();
      expect(inDialog().getByRole('button', { name: /^Midori/ })).toBeTruthy();
    });
  });
});

describe('the page of all pictures', () => {
  const openPage = async (name = 'Midori') => {
    await openBelt(name);
    fireEvent.click(inPanel().getByRole('button', { name: /^All \d+ pictures$/ }));
    return inDialog().findByRole('button', { name: 'Open picture 1' });
  };
  const cells = () => inDialog().getAllByRole('button', { name: /^Open picture/ });

  it('replaces the list and the panel with the name, the count with the series, and the first 60', async () => {
    renderWindow();
    await openPage();
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(inDialog().getByRole('heading', { name: 'Midori' })).toBeTruthy();
    expect(inDialog().getByText('130 pictures · Blue Archive')).toBeTruthy();
    expect(inDialog().queryByRole('textbox', { name: 'Find a character or series' })).toBeNull();
    expect(cells()).toHaveLength(60);
    expect(backend.of('GET', '/characters/d%3A1/pictures?offset=0&limit=60')).toHaveLength(1);
    expect(cells()[0].querySelector('img').getAttribute('src')).toContain('midori-0.jpg');
  });

  it('loads the next 60 with next_offset when the end comes near, and stops at the last page', async () => {
    renderWindow();
    await openPage();
    await scrollToEnd();
    await waitFor(() => expect(cells()).toHaveLength(120));
    expect(backend.of('GET', '/characters/d%3A1/pictures?offset=60&limit=60')).toHaveLength(1);
    await scrollToEnd();
    await waitFor(() => expect(cells()).toHaveLength(130));
    expect(backend.of('GET', '/characters/d%3A1/pictures?offset=120&limit=60')).toHaveLength(1);
    await scrollToEnd();
    expect(backend.calls.filter((call) => call.path.includes('offset=180'))).toHaveLength(0);
    expect(cells()[129].querySelector('img').getAttribute('src')).toContain('midori-129.jpg');
  });

  it('does not show a picture twice when the order moved on the server meanwhile', async () => {
    renderWindow();
    await openPage();
    backend.on('GET /characters/d%3A1/pictures?offset=60&limit=60', () => respond({
      available: true, id: 'd:1', count: 130, offset: 60, next_offset: 120, results: MIDORI_PICTURES.slice(59, 119),
    }));
    await scrollToEnd();
    await waitFor(() => expect(cells()).toHaveLength(119));
  });

  it('has a Load more button where the browser cannot watch the scrolling, and when a page failed', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    renderWindow();
    await openPage();
    backend.on('GET /characters/d%3A1/pictures?offset=60&limit=60', () => failure(500, null));
    fireEvent.click(inDialog().getByRole('button', { name: 'Load more' }));
    expect((await inDialog().findByRole('alert')).textContent).toContain('Couldn\'t load the pictures.');
    expect(cells()).toHaveLength(60);
    backend.on('GET /characters/d%3A1/pictures?offset=60&limit=60', () => respond({
      available: true, id: 'd:1', count: 130, offset: 60, next_offset: 120, results: MIDORI_PICTURES.slice(60, 120),
    }));
    fireEvent.click(inDialog().getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(cells()).toHaveLength(120));
  });

  it('rings the cover and tags it, and offers "Use as cover" on the others', async () => {
    renderWindow();
    await openPage();
    expect(inDialog().getAllByText('Cover')).toHaveLength(1);
    expect(cells()[0].closest('div').className).toContain('ring-');
    expect(cells()[1].closest('div').className).not.toContain('ring-');
    expect(inDialog().getAllByRole('button', { name: 'Use as cover' })).toHaveLength(59);
    // On a touch screen, which has no hover, they are always visible
    expect(inDialog().getAllByRole('button', { name: 'Use as cover' })[0].className).toContain('[@media(hover:none)]:opacity-100');
  });

  it('sets the cover, loads the list again, and moves the ring', async () => {
    backend.on(`POST ${COVER_OF_MIDORI}`, () => respond({ preview: { path: '/pictures/midori-2.jpg', media_type: 'image', timestamp_seconds: null } }));
    renderWindow();
    await openPage();
    const before = reloads();
    fireEvent.click(inDialog().getAllByRole('button', { name: 'Use as cover' })[1]);
    await waitFor(() => expect(backend.of('POST', COVER_OF_MIDORI)).toHaveLength(1));
    expect(backend.of('POST', COVER_OF_MIDORI)[0].body).toEqual({ path: '/pictures/midori-2.jpg', timestamp_seconds: null });
    await waitFor(() => expect(reloads()).toBe(before + 1));
    expect(inDialog().getAllByText('Cover')).toHaveLength(1);
    expect(cells()[2].closest('div').className).toContain('ring-');
    expect(cells()[0].closest('div').className).not.toContain('ring-');
    // Nothing moved: the first picture is still first
    expect(cells()[0].querySelector('img').getAttribute('src')).toContain('midori-0.jpg');
  });

  it('opens a picture full size with the pictures loaded so far', async () => {
    const { onOpenPicture } = renderWindow();
    await openPage();
    fireEvent.click(cells()[2]);
    expect(onOpenPicture).toHaveBeenCalledTimes(1);
    const [items, index, options] = onOpenPicture.mock.calls[0];
    expect(items).toHaveLength(60);
    expect(index).toBe(2);
    expect(options.canSetCover).toBe(true);
  });

  it('has no cover buttons for a viewer', async () => {
    const { onOpenPicture } = renderWindow({ session: VIEWER });
    await openPage();
    expect(inDialog().getAllByText('Cover')).toHaveLength(1);
    expect(inDialog().queryByRole('button', { name: 'Use as cover' })).toBeNull();
    fireEvent.click(cells()[0]);
    expect(onOpenPicture.mock.calls[0][2].canSetCover).toBe(false);
  });

  it('goes back to the panel with the arrow, and with Esc before the window closes', async () => {
    const { onClose } = renderWindow();
    await openPage();
    fireEvent.click(inDialog().getByRole('button', { name: 'Back' }));
    expect(inPanel().getByRole('heading', { name: 'Midori' })).toBeTruthy();
    fireEvent.click(inPanel().getByRole('button', { name: /^All \d+ pictures$/ }));
    await inDialog().findByRole('button', { name: 'Open picture 1' });
    press();
    expect(inPanel().getByRole('heading', { name: 'Midori' })).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('brings the belt back on the picture last seen in the full-size view', async () => {
    const { onOpenPicture } = renderWindow();
    await openPage();
    fireEvent.click(cells()[0]);
    const [items, , options] = onOpenPicture.mock.calls[0];
    act(() => { options.onClosed(items[4]); });
    fireEvent.click(inDialog().getByRole('button', { name: 'Back' }));
    expect(await inPanel().findByText('5 / 20')).toBeTruthy();
    expect(srcOf(middle())).toContain('midori-4.jpg');
  });

  it('says when the pictures cannot be loaded, and loads them again on Retry', async () => {
    backend.on('GET /characters/d%3A1/pictures?offset=0&limit=60', () => failure(500, null));
    renderWindow();
    await openBelt();
    fireEvent.click(inPanel().getByRole('button', { name: 'All 130 pictures' }));
    expect((await inDialog().findByRole('alert')).textContent).toContain('Couldn\'t load the pictures.');
    backend.on('GET /characters/d%3A1/pictures?offset=0&limit=60', () => respond({
      available: true, id: 'd:1', count: 130, offset: 0, next_offset: 60, results: MIDORI_PICTURES.slice(0, 60),
    }));
    fireEvent.click(inDialog().getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(cells()).toHaveLength(60));
  });

  describe('when the characters of a picture are corrected in the full-size view', () => {
    const MAPLE_PICTURES = pictures(25, 'maple');
    const MAPLE_FIRST_PAGE = '/characters/d%3A4/pictures?offset=0&limit=60';
    // Maple has more pictures than the belt holds, so its panel has the "All 25 pictures" button
    const setMaple = (list) => {
      backend.pictures['d:4'] = list;
      backend.list = makeList(
        [MIDORI, SMALL, ONE, makeCharacter('d:4', { en: 'Maple', count: list.length, preview: coverOf(list) })],
        { series: SERIES }
      );
    };
    const answer = (list, count = list.length) => respond({ ...picturesPage(list, 0, 60, count), id: 'd:4' });
    // Opens the page of Maple and a picture on it, and gives what the app would call when the user corrected it
    const openMaple = async () => {
      const window = renderWindow();
      await openPage('Maple');
      fireEvent.click(cells()[0]);
      const options = window.onOpenPicture.mock.calls[0][2];
      return { ...window, changed: () => act(() => { options.onCharactersChanged(); }) };
    };
    const srcs = () => cells().map((cell) => cell.querySelector('img').getAttribute('src'));

    beforeEach(() => setMaple(MAPLE_PICTURES));

    it('takes the picture that left the character off the page without emptying it, and updates the count and the cover', async () => {
      const { changed } = await openMaple();
      expect(cells()).toHaveLength(25);
      expect(inDialog().getByText('25 pictures')).toBeTruthy();
      const held = deferred();
      backend.on(`GET ${MAPLE_FIRST_PAGE}`, () => held.promise);
      const before = reloads();
      // The fewest pictures the grid ever showed from here on
      let fewest = Infinity;
      const watcher = new MutationObserver(() => {
        fewest = Math.min(fewest, document.querySelectorAll('[aria-label^="Open picture"]').length);
      });
      watcher.observe(document.body, { childList: true, subtree: true });
      try {
        setMaple(MAPLE_PICTURES.slice(1));
        changed();
        await waitFor(() => expect(reloads()).toBe(before + 1));
        await waitFor(() => expect(backend.of('GET', MAPLE_FIRST_PAGE)).toHaveLength(2));
        // The new answer is not here yet: the old pictures stay, with no "loading"
        expect(cells()).toHaveLength(25);
        expect(inDialog().queryByRole('status')).toBeNull();
        await act(async () => { held.resolve(answer(MAPLE_PICTURES.slice(1))); });
        await waitFor(() => expect(cells()).toHaveLength(24));
      } finally {
        watcher.disconnect();
      }
      expect(fewest).toBeGreaterThanOrEqual(24);
      expect(inDialog().getByText('24 pictures')).toBeTruthy();
      expect(srcs().some((src) => src.includes('maple-0.jpg'))).toBe(false);
      expect(srcs()[0]).toContain('maple-1.jpg');
      // The list has loaded again: the new cover (the first picture now) is ringed
      await waitFor(() => expect(cells()[0].closest('div').className).toContain('ring-'));
      expect(inDialog().getAllByText('Cover')).toHaveLength(1);
    });

    it('shows a picture that was added to the character, in the place the backend gives it', async () => {
      const { changed } = await openMaple();
      const added = makePicture('/pictures/maple-new.jpg');
      setMaple([MAPLE_PICTURES[0], added, ...MAPLE_PICTURES.slice(1)]);
      changed();
      await waitFor(() => expect(cells()).toHaveLength(26));
      expect(inDialog().getByText('26 pictures')).toBeTruthy();
      expect(srcs()[1]).toContain('maple-new.jpg');
      expect(srcs()[2]).toContain('maple-1.jpg');
    });

    it('asks again for every page it has loaded, and goes on from where the new answer ends', async () => {
      const { onOpenPicture } = renderWindow();
      await openPage();
      await scrollToEnd();
      await waitFor(() => expect(cells()).toHaveLength(120));
      fireEvent.click(cells()[0]);
      const options = onOpenPicture.mock.calls[0][2];
      backend.pictures['d:1'] = MIDORI_PICTURES.filter((_, index) => index !== 5);
      act(() => { options.onCharactersChanged(); });
      await waitFor(() => expect(inDialog().getByText('129 pictures · Blue Archive')).toBeTruthy());
      expect(cells()).toHaveLength(120);
      expect(cells()[5].querySelector('img').getAttribute('src')).toContain('midori-6.jpg');
      expect(backend.of('GET', '/characters/d%3A1/pictures?offset=0&limit=60')).toHaveLength(2);
      expect(backend.of('GET', '/characters/d%3A1/pictures?offset=60&limit=60')).toHaveLength(2);
      expect(backend.calls.filter((call) => call.path.includes('offset=120'))).toHaveLength(0);
      // Not at the end: the next 60 follow, from the new answer's next offset
      await scrollToEnd();
      await waitFor(() => expect(cells()).toHaveLength(129));
      expect(backend.of('GET', '/characters/d%3A1/pictures?offset=120&limit=60')).toHaveLength(1);
    });

    it('keeps the pictures it shows when the new answer does not come', async () => {
      const { changed } = await openMaple();
      backend.on(`GET ${MAPLE_FIRST_PAGE}`, () => failure(500, null));
      setMaple(MAPLE_PICTURES.slice(1));
      changed();
      await waitFor(() => expect(backend.of('GET', MAPLE_FIRST_PAGE)).toHaveLength(2));
      await act(async () => {});
      expect(cells()).toHaveLength(25);
      expect(inDialog().getByText('25 pictures')).toBeTruthy();
      expect(inDialog().queryByRole('status')).toBeNull();
      expect(inDialog().queryByRole('alert')).toBeNull();
    });

    it('ignores the new answer when the page was left meanwhile', async () => {
      const { changed } = await openMaple();
      const held = deferred();
      backend.on(`GET ${MAPLE_FIRST_PAGE}`, () => held.promise);
      setMaple(MAPLE_PICTURES.slice(1));
      changed();
      await waitFor(() => expect(backend.of('GET', MAPLE_FIRST_PAGE)).toHaveLength(2));
      fireEvent.click(inDialog().getByRole('button', { name: 'Back' }));
      expect(inPanel().getByRole('heading', { name: 'Maple' })).toBeTruthy();
      await act(async () => { held.resolve(answer(MAPLE_PICTURES.slice(1))); });
      expect(screen.queryByRole('button', { name: /^Open picture/ })).toBeNull();
      expect(inPanel().getByRole('heading', { name: 'Maple' })).toBeTruthy();
    });

    it('leaves the page when the character is gone from the list', async () => {
      const { changed } = await openMaple();
      backend.on(`GET ${MAPLE_FIRST_PAGE}`, () => failure(404, null));
      backend.list = makeList([MIDORI, SMALL, ONE], { series: SERIES });
      changed();
      expect(await inDialog().findByRole('button', { name: /^Midori/ })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /^Open picture/ })).toBeNull();
      expect(inDialog().queryByRole('button', { name: /^Maple/ })).toBeNull();
    });
  });

  it('is gone when a section is chosen, and asks nothing while the list is shown', async () => {
    renderWindow();
    await openPage();
    fireEvent.click(inDialog().getByRole('tab', { name: /^All/ }));
    expect(await inDialog().findByRole('button', { name: /^Midori/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open picture 1' })).toBeNull();
    expect(listCalls().length).toBeGreaterThan(0);
  });
});
