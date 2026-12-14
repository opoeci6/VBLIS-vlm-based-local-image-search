import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import i18n from '../../../i18n';
import { resetBackToCloseForTests } from '../../../hooks/useBackToClose';
import { resetEscapeKeyForTests } from '../../../hooks/useEscapeKey';
import { DESKTOP_SESSION } from '../../../session/sessionContext';
import {
  deferred, failure, installCharactersBackend, makeCharacter, makeList, makeOwn, respond,
} from '../../../test/charactersFixtures';
import { VIEWER, renderWindow } from '../../../test/charactersWindowHarness';
import { CharactersWindow } from './CharactersWindow';

const SERIES = [
  { id: 'blue_archive', en: 'Blue Archive', zh: '蔚蓝档案', own: false },
  { id: 'arknights', en: 'Arknights', zh: '明日方舟', own: false },
  { id: 'own:mystory', en: 'My Story', zh: null, own: true },
];
const MIDORI = makeCharacter('d:1', {
  en: 'Midori', zh: '才羽绿', count: 23, series: ['blue_archive'], names: ['さいばミドリ'], mine: ['midori-chan'],
});
const MOMOI = makeCharacter('d:2', { en: 'Momoi', zh: '才羽桃井', count: 1203, series: ['blue_archive'] });
const AMIYA = makeCharacter('d:3', { en: 'Amiya', zh: '阿米娅', count: 5, series: ['arknights'] });
const KEI = makeOwn('s:aa', 'Kei', { count: 27, series: ['own:mystory'], series_text: 'My Story' });
const LONER = makeOwn('s:bb', 'Loner', { count: 0, preview: null, examples: 3 });
const LIST = makeList([MIDORI, MOMOI, AMIYA, KEI, LONER], { series: SERIES, all_series: SERIES.slice(0, 2) });

let backend;

beforeEach(() => {
  localStorage.clear();
  backend = installCharactersBackend({ list: LIST });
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
// The cards (or rows) that can be chosen: buttons that are pressed or not, outside the switch of the view
const cards = () => inDialog().getAllByRole('button').filter((button) => button.hasAttribute('aria-pressed') && !button.closest('[role="group"]'));
const cardNames = () => cards().map((button) => button.querySelector('.truncate').textContent);
const tab = (name) => inDialog().getByRole('tab', { name });
const search = () => inDialog().getByRole('textbox', { name: 'Find a character or series' });
const type = (text) => fireEvent.change(search(), { target: { value: text } });
const loaded = () => inDialog().findByRole('button', { name: /^Midori/ });
const pickFrom = (menuName, optionName) => {
  fireEvent.click(inDialog().getByRole('button', { name: menuName }));
  fireEvent.click(screen.getByRole('option', { name: optionName }));
};
const press = (key = 'Escape') => fireEvent.keyDown(document.body, { key });

describe('CharactersWindow: the list', () => {
  it('loads the list when it opens, tells the app, and shows the sections with their counts', async () => {
    const { onLoaded } = renderWindow();
    await loaded();
    expect(backend.of('GET', '/characters/list')).toHaveLength(1);
    expect(onLoaded).toHaveBeenCalledWith(LIST.characters);
    expect(tab('All 5').getAttribute('aria-selected')).toBe('true');
    expect(tab('Your characters 2')).toBeTruthy();
    expect(tab('Unrecognized')).toBeTruthy();
    expect(tab('May show more characters')).toBeTruthy();
    // The series, the one with most pictures first
    const tabs = inDialog().getAllByRole('tab').map((entry) => entry.textContent);
    expect(tabs.slice(4)).toEqual(['Blue Archive2', 'My Story1', 'Arknights1']);
    expect(inDialog().getByText('Series', { selector: 'p' })).toBeTruthy();
  });

  it('shows a spinner first and keeps the old list while a reload runs', async () => {
    const second = deferred();
    renderWindow();
    expect(inDialog().getByRole('status').textContent).toBe('Loading characters');
    await loaded();
    backend.on('GET /characters/list', () => second.promise);
    fireEvent.click(inDialog().getByRole('button', { name: 'Details of Kei' }));
    fireEvent.click(inDialog().getByRole('button', { name: 'Edit' }));
    fireEvent.change(inDialog().getByLabelText('Name'), { target: { value: 'Kei 2' } });
    backend.on('PATCH /characters/own/s%3Aaa', () => respond({}));
    fireEvent.click(inDialog().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(backend.of('GET', '/characters/list')).toHaveLength(2));
    // The answer is held back: the cards are still there
    expect(cards().length).toBe(5);
    await act(async () => second.resolve(respond(makeList([AMIYA], { series: SERIES }))));
    await waitFor(() => expect(cards()).toHaveLength(1));
  });

  it('puts the own characters first under their own heading in All, the others under Found by VBLIS', async () => {
    renderWindow();
    await loaded();
    expect(inDialog().getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent))
      .toEqual(['Your characters2', 'Found by VBLIS3']);
    expect(cardNames()).toEqual(['Kei', 'Loner', 'Momoi', 'Midori', 'Amiya']);
    // The series is on the card in All
    expect(cards()[2].textContent).toContain('Blue Archive · 1,203');
  });

  it('shows a series with the own characters first and no headings', async () => {
    const mine = makeOwn('s:cc', 'Blue Own', { count: 2, series: ['blue_archive'], series_text: 'Blue Archive' });
    backend.list = makeList([MIDORI, MOMOI, mine], { series: SERIES });
    renderWindow();
    await loaded();
    fireEvent.click(tab('Blue Archive 3'));
    expect(cardNames()).toEqual(['Blue Own', 'Momoi', 'Midori']);
    expect(inDialog().queryAllByRole('heading', { level: 3 })).toHaveLength(0);
    expect(tab('Blue Archive 3').getAttribute('aria-selected')).toBe('true');
  });

  it('shows Your characters with one heading per series and No series last', async () => {
    renderWindow();
    await loaded();
    fireEvent.click(tab('Your characters 2'));
    expect(inDialog().getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent))
      .toEqual(['My Story1', 'No series1']);
    expect(cardNames()).toEqual(['Kei', 'Loner']);
    expect(inDialog().getByText(/To add another, choose/)).toBeTruthy();
  });

  it('moves between the sections with the arrow keys of the tabs', async () => {
    renderWindow();
    await loaded();
    const all = tab('All 5');
    all.focus();
    fireEvent.keyDown(all, { key: 'ArrowDown' });
    expect(tab('Your characters 2').getAttribute('aria-selected')).toBe('true');
    expect(document.activeElement).toBe(tab('Your characters 2'));
    fireEvent.keyDown(tab('Your characters 2'), { key: 'End' });
    expect(tab('Arknights 1').getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(tab('Arknights 1'), { key: 'Home' });
    expect(tab('All 5').getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(tab('All 5'), { key: 'ArrowUp' });
    expect(tab('Arknights 1').getAttribute('aria-selected')).toBe('true');
  });

  it('starts on the section it is asked for', async () => {
    renderWindow({ startSection: 'own' });
    await waitFor(() => expect(cardNames()).toEqual(['Kei', 'Loner']));
    expect(tab('Your characters 2').getAttribute('aria-selected')).toBe('true');
  });

  it('says so when finding characters is not ready, and offers Retry when the list fails', async () => {
    backend.list = makeList([], { available: false });
    renderWindow();
    expect(await inDialog().findByText('Finding characters isn\'t ready yet. Try again in a moment.')).toBeTruthy();
    cleanup();

    let attempts = 0;
    backend.on('GET /characters/list', () => {
      attempts += 1;
      return attempts === 1 ? failure(500, null) : respond(LIST);
    });
    renderWindow();
    expect(await inDialog().findByText('Couldn\'t load the characters.')).toBeTruthy();
    fireEvent.click(inDialog().getByRole('button', { name: 'Retry' }));
    await loaded();
    expect(attempts).toBe(2);
  });

  it('says what an empty library or a search without a hit means', async () => {
    backend.list = makeList([]);
    renderWindow();
    expect(await inDialog().findByText('VBLIS hasn\'t found any character in your pictures yet.')).toBeTruthy();
    type('  zzz ');
    expect(inDialog().getByText('No character is called “zzz”.')).toBeTruthy();
  });
});

describe('CharactersWindow: sorting and the view', () => {
  it('sorts by pictures and by name, both ways', async () => {
    renderWindow();
    await loaded();
    pickFrom(/^Sort/, 'Fewest pictures');
    expect(cardNames()).toEqual(['Loner', 'Kei', 'Amiya', 'Midori', 'Momoi']);
    pickFrom(/^Sort/, 'Name, A to Z');
    expect(cardNames()).toEqual(['Kei', 'Loner', 'Amiya', 'Midori', 'Momoi']);
    pickFrom(/^Sort/, 'Name, Z to A');
    expect(cardNames()).toEqual(['Loner', 'Kei', 'Momoi', 'Midori', 'Amiya']);
    pickFrom(/^Sort/, 'Most pictures');
    expect(cardNames()).toEqual(['Kei', 'Loner', 'Momoi', 'Midori', 'Amiya']);
  });

  it('compares names in the interface language', async () => {
    await i18n.changeLanguage('zh-CN');
    renderWindow();
    await inDialog().findByRole('button', { name: /^才羽绿 蔚蓝档案/ });
    pickFrom(/^排序/, '名称 A 到 Z');
    // Pinyin: 阿米娅, 才羽绿, 才羽桃井, with the own characters (Kei, Loner) first
    expect(cardNames()).toEqual(['Kei', 'Loner', '阿米娅', '才羽绿', '才羽桃井']);
  });

  it('remembers the sort and the grid or list, and starts with grid and most pictures', async () => {
    const { unmount } = renderWindow();
    await loaded();
    expect(inDialog().getByRole('button', { name: 'Grid' }).getAttribute('aria-pressed')).toBe('true');
    expect(inDialog().getByRole('button', { name: /^Sort/ }).textContent).toContain('Most pictures');
    fireEvent.click(inDialog().getByRole('button', { name: 'List' }));
    pickFrom(/^Sort/, 'Name, Z to A');
    expect(JSON.parse(localStorage.getItem('characters_window'))).toEqual({ view: 'list', sort: 'za' });
    unmount();

    renderWindow();
    await loaded();
    expect(inDialog().getByRole('button', { name: 'List' }).getAttribute('aria-pressed')).toBe('true');
    expect(inDialog().getByRole('button', { name: /^Sort/ }).textContent).toContain('Name, Z to A');
    expect(cardNames()).toEqual(['Loner', 'Kei', 'Momoi', 'Midori', 'Amiya']);
    // A row shows the other names and the count
    expect(cards()[3].textContent).toContain('才羽绿, さいばミドリ, midori-chan');
  });

  it('ignores garbage in the storage', async () => {
    localStorage.setItem('characters_window', JSON.stringify({ view: 'cube', sort: 7 }));
    renderWindow();
    await loaded();
    expect(inDialog().getByRole('button', { name: 'Grid' }).getAttribute('aria-pressed')).toBe('true');
    expect(inDialog().getByRole('button', { name: /^Sort/ }).textContent).toContain('Most pictures');
  });
});

describe('CharactersWindow: search', () => {
  it('finds by name, by the other name, by a name the user gave and by the series, and selects no section', async () => {
    renderWindow();
    await loaded();
    type('chan');
    expect(cardNames()).toEqual(['Midori']);
    expect(inDialog().getAllByRole('tab').every((entry) => entry.getAttribute('aria-selected') === 'false')).toBe(true);
    type('才羽');
    expect(cardNames()).toEqual(['Momoi', 'Midori']);
    type('さいばミドリ');
    expect(cardNames()).toEqual(['Midori']);
    type('arknights');
    expect(cardNames()).toEqual(['Amiya']);
    type('mystory');
    expect(cardNames()).toEqual(['Kei']);
  });

  it('searches all characters whatever the section, and choosing a section clears the text', async () => {
    renderWindow();
    await loaded();
    fireEvent.click(tab('Arknights 1'));
    type('midori');
    expect(cardNames()).toEqual(['Midori']);
    fireEvent.click(tab('Arknights 1'));
    expect(search().value).toBe('');
    expect(cardNames()).toEqual(['Amiya']);
  });

  it('puts the own characters first under a heading in the results, and can be cleared', async () => {
    renderWindow();
    await loaded();
    type('k');
    expect(cardNames()).toEqual(['Kei', 'Amiya']);
    fireEvent.click(inDialog().getByRole('button', { name: 'Clear search' }));
    expect(search().value).toBe('');
    expect(cards()).toHaveLength(5);
  });
});

describe('CharactersWindow: choosing', () => {
  it('chooses with a click, hands the list\'s character to the app, and shows the footer', async () => {
    const { onToggle, onShow } = renderWindow();
    await loaded();
    expect(inDialog().queryByRole('list', { name: 'Chosen characters' })).toBeNull();
    fireEvent.click(cards()[3]);
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle.mock.calls[0][0]).toBe(MIDORI);
    expect(cards()[3].getAttribute('aria-pressed')).toBe('true');
    const footer = inDialog().getByRole('list', { name: 'Chosen characters' });
    expect(within(footer).getByText('Midori')).toBeTruthy();
    expect(within(footer).queryByText('together in one picture')).toBeNull();

    fireEvent.click(cards()[4]);
    expect(within(footer).getByText('together in one picture')).toBeTruthy();
    fireEvent.click(inDialog().getByRole('button', { name: 'Show pictures' }));
    expect(onShow).toHaveBeenCalledTimes(1);
  });

  it('un-chooses with the x of a chip and clears with Clear', async () => {
    renderWindow({ selected: [{ id: 'd:1', en: 'Midori', zh: '才羽绿', name: null, own: false }, { id: 'd:3', en: 'Amiya', zh: null, name: null, own: false }] });
    await loaded();
    expect(cards().filter((card) => card.getAttribute('aria-pressed') === 'true')).toHaveLength(2);
    fireEvent.click(inDialog().getByRole('button', { name: 'Remove Midori' }));
    expect(cards().filter((card) => card.getAttribute('aria-pressed') === 'true')).toHaveLength(1);
    fireEvent.click(inDialog().getByRole('button', { name: 'Clear' }));
    expect(inDialog().queryByRole('list', { name: 'Chosen characters' })).toBeNull();
  });

  it('disables the others at the limit of ten', async () => {
    const many = Array.from({ length: 12 }, (_, index) => makeCharacter(`d:${100 + index}`, { en: `Char ${index}`, count: 100 - index }));
    backend.list = makeList(many);
    renderWindow();
    await inDialog().findByRole('button', { name: /^Char 0/ });
    for (let index = 0; index < 10; index += 1) fireEvent.click(cards()[index]);
    expect(cards().filter((card) => card.disabled)).toHaveLength(2);
    expect(cards()[10].disabled).toBe(true);
    expect(cards()[0].disabled).toBe(false);
    expect(inDialog().getByText('You can choose up to 10 characters.')).toBeTruthy();
    fireEvent.click(cards()[0]);
    expect(cards().filter((card) => card.disabled)).toHaveLength(0);
  });
});

describe('CharactersWindow: pictures', () => {
  it('shows a person icon for a character without a picture, and when a picture does not load', async () => {
    renderWindow();
    await loaded();
    const loner = cards()[1];
    expect(loner.querySelector('img')).toBeNull();
    expect(within(loner).getByTestId('character-no-picture')).toBeTruthy();

    const midori = cards()[3];
    const picture = midori.querySelector('img');
    expect(picture.getAttribute('src')).toContain('/image?path=%2Fpictures%2Fd%3A1.jpg&size=thumbnail');
    fireEvent.error(picture);
    expect(midori.querySelector('img')).toBeNull();
    expect(within(midori).getByTestId('character-no-picture')).toBeTruthy();
  });

  it('draws a long list in steps of 120', async () => {
    class Observer {
      static all = [];

      constructor(callback) {
        this.callback = callback;
        this.live = true;
        Observer.all.push(this);
      }

      observe() {}

      disconnect() { this.live = false; }
    }
    vi.stubGlobal('IntersectionObserver', Observer);
    const many = Array.from({ length: 300 }, (_, index) => makeCharacter(`d:${1000 + index}`, { en: `Char ${index}`, count: 1000 - index }));
    backend.list = makeList(many);
    renderWindow();
    await inDialog().findByRole('button', { name: /^Char 0/ });
    expect(cards()).toHaveLength(120);
    const come = () => act(() => {
      Observer.all.filter((observer) => observer.live).at(-1).callback([{ isIntersecting: true }]);
    });
    come();
    expect(cards()).toHaveLength(240);
    come();
    expect(cards()).toHaveLength(300);
    expect(Observer.all.filter((observer) => observer.live)).toHaveLength(0);
  });
});

describe('CharactersWindow: who sees what', () => {
  it('shows a viewer no Unrecognized and asks for no groups', async () => {
    renderWindow({ session: VIEWER, startSection: 'unknown' });
    await loaded();
    expect(inDialog().queryByRole('tab', { name: /Unrecognized/ })).toBeNull();
    expect(tab('All 5').getAttribute('aria-selected')).toBe('true');
    expect(backend.of('GET', '/characters/unknown')).toHaveLength(0);
  });

  it('shows the same to the owner of a read-only copy', async () => {
    renderWindow({ session: DESKTOP_SESSION, readOnly: true });
    await loaded();
    expect(inDialog().queryByRole('tab', { name: /Unrecognized/ })).toBeNull();
    expect(inDialog().queryByRole('tab', { name: /May show more/ })).toBeNull();
    expect(inDialog().queryByText(/To add another/)).toBeNull();
  });
});

describe('CharactersWindow: the narrow window', () => {
  it('has a menu with a caption, the current choice and its count, with the same entries and a Series heading', async () => {
    renderWindow();
    await loaded();
    const menu = inDialog().getByRole('button', { name: /^Series All/ });
    expect(menu.textContent).toBe('SeriesAll5');
    fireEvent.click(menu);
    const list = screen.getByRole('listbox');
    expect(within(list).getAllByRole('option').map((option) => option.textContent)).toEqual([
      'All5', 'Your characters2', 'Unrecognized', 'May show more characters', 'Blue Archive2', 'My Story1', 'Arknights1',
    ]);
    expect(within(list).getByText('Series')).toBeTruthy();
    fireEvent.click(within(list).getByRole('option', { name: 'Arknights 1' }));
    expect(cardNames()).toEqual(['Amiya']);
    expect(tab('Arknights 1').getAttribute('aria-selected')).toBe('true');
  });

  it('says Search results while there is text', async () => {
    renderWindow();
    await loaded();
    type('midori');
    expect(inDialog().getByRole('button', { name: /^Series Search results/ })).toBeTruthy();
  });
});

describe('CharactersWindow: opening and closing', () => {
  it('is nothing at all while it is closed: no request, no key handler', () => {
    const onClose = vi.fn();
    const { container } = render(
      <CharactersWindow isOpen={false} onClose={onClose} selected={[]} onToggle={() => {}} onClear={() => {}} onShow={() => {}} setToast={() => {}} />
    );
    expect(container.innerHTML).toBe('');
    expect(backend.fetch).not.toHaveBeenCalled();
    press();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes with Esc, the close button and a click on the backdrop', async () => {
    const { onClose } = renderWindow();
    await loaded();
    press();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'reopen' }));
    await loaded();
    fireEvent.click(inDialog().getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: 'reopen' }));
    await loaded();
    fireEvent.click(dialog().parentElement);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it('is a blurred overlay of its own above the Filters panel and below the full-size view', async () => {
    renderWindow();
    await loaded();
    const overlay = dialog().parentElement;
    expect(overlay.className).toContain('app-overlay');
    expect(overlay.className).toContain('z-[65]');
    expect(overlay.className).toContain('top-8');
  });

  it('loads again when it is opened again, and drops an answer that comes after it was closed', async () => {
    const { onLoaded } = renderWindow();
    await loaded();
    expect(onLoaded).toHaveBeenCalledTimes(1);
    press();

    const late = deferred();
    backend.on('GET /characters/list', () => late.promise);
    fireEvent.click(screen.getByRole('button', { name: 'reopen' }));
    await waitFor(() => expect(backend.of('GET', '/characters/list')).toHaveLength(2));
    press();
    await act(async () => late.resolve(respond(LIST)));
    expect(onLoaded).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('is in Chinese when the interface is', async () => {
    await i18n.changeLanguage('zh-CN');
    renderWindow();
    await inDialog().findByRole('button', { name: /^才羽绿 蔚蓝档案/ });
    expect(screen.getByRole('dialog', { name: '角色' })).toBeTruthy();
    expect(tab('全部 5')).toBeTruthy();
    expect(tab('我的角色 2')).toBeTruthy();
    expect(tab('未识别')).toBeTruthy();
    expect(tab('蔚蓝档案 2')).toBeTruthy();
    expect(inDialog().getByPlaceholderText('查找角色或作品')).toBeTruthy();
  });
});
