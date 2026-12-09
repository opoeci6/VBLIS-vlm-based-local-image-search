import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import i18n from '../../../i18n';
import { resetBackToCloseForTests } from '../../../hooks/useBackToClose';
import { resetEscapeKeyForTests } from '../../../hooks/useEscapeKey';
import { installCharactersBackend, makeCharacter, makeList, makeOwn } from '../../../test/charactersFixtures';
import { renderWindow } from '../../../test/charactersWindowHarness';

// The long names of cards and rows scroll while hovered; the count after the series always stays.

const SERIES = [{ id: 'blue_archive', en: 'Blue Archive', zh: '蔚蓝档案', own: false }];
const MIDORI = makeCharacter('d:1', { en: 'Midori', zh: '才羽绿', count: 23, series: ['blue_archive'], names: ['さいばミドリ'] });
const KEI = makeOwn('s:aa', 'Kei', { count: 27 });

beforeEach(() => {
  localStorage.clear();
  installCharactersBackend({ list: makeList([MIDORI, KEI], { series: SERIES }) });
  // jsdom has no layout: every line overflows its room
  Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get: () => 300 });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 100 });
});

afterEach(() => {
  cleanup();
  resetEscapeKeyForTests();
  resetBackToCloseForTests();
  vi.unstubAllGlobals();
  delete HTMLElement.prototype.scrollWidth;
  delete HTMLElement.prototype.clientWidth;
  localStorage.clear();
});

const dialog = () => screen.getByRole('dialog');
const card = async () => (await within(dialog()).findByRole('button', { name: /^Midori/ })).closest('.group\\/card');
const moving = (scope) => [...scope.querySelectorAll('.marquee-run')].map((line) => line.textContent);

describe('the cards of the Characters window', () => {
  it('scroll the name and the series while hovered, and keep the count out of it', async () => {
    renderWindow();
    const element = await card();
    expect(moving(element)).toEqual([]);
    fireEvent.mouseEnter(element);
    expect(moving(element)).toEqual(['Midori', 'Blue Archive']);
    // The count has a span of its own that does not shrink or scroll
    const count = within(element).getByText('23');
    expect(count.className).toContain('flex-shrink-0');
    expect(count.querySelector('.marquee-run')).toBeNull();
    fireEvent.mouseLeave(element);
    expect(moving(element)).toEqual([]);
  });

  it('give the full name and series in a tooltip, and scroll nothing, when the system asks for less motion', async () => {
    vi.stubGlobal('matchMedia', vi.fn((query) => ({ matches: query === '(prefers-reduced-motion: reduce)' })));
    renderWindow();
    const element = await card();
    fireEvent.mouseEnter(element);
    expect(moving(element)).toEqual([]);
    expect(within(element).getByRole('button', { name: /^Midori/ }).getAttribute('title')).toBe('Midori\nBlue Archive');
  });

  it('have no tooltip otherwise', async () => {
    renderWindow();
    expect((await card()).querySelector('button').hasAttribute('title')).toBe(false);
  });

  it('in the list scroll the name, the other names and the series of the row', async () => {
    localStorage.setItem('characters_window', JSON.stringify({ view: 'list', sort: 'most' }));
    renderWindow();
    const row = (await within(dialog()).findByRole('button', { name: /^Midori/ })).parentElement;
    fireEvent.mouseEnter(row);
    expect(moving(row)).toEqual(['Midori', '才羽绿, さいばミドリ', 'Blue Archive']);
    fireEvent.mouseLeave(row);
    expect(moving(row)).toEqual([]);
  });
});

describe('the Chinese wording of the window', () => {
  it('calls the own characters 我的角色 and 自定义角色, the others 自动识别, and the names 自定义名称', async () => {
    await i18n.changeLanguage('zh-CN');
    renderWindow();
    await within(dialog()).findByRole('button', { name: /^才羽绿 蔚蓝档案/ });
    expect(within(dialog()).getByRole('tab', { name: '我的角色 1' })).toBeTruthy();
    expect(within(dialog()).getByRole('heading', { name: '自动识别 1' })).toBeTruthy();
    expect(within(dialog()).getByText('自定义角色')).toBeTruthy();
    fireEvent.click(within(dialog()).getByRole('button', { name: '才羽绿 的详情' }));
    expect(within(screen.getByRole('complementary')).getByText('自定义名称')).toBeTruthy();
  });
});
