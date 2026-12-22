import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createElement } from 'react';
import i18n from '../../i18n';
import { resetBackToCloseForTests } from '../../hooks/useBackToClose';
import { resetEscapeKeyForTests } from '../../hooks/useEscapeKey';
import { ReplicaContext } from '../../session/replicaContext';
import { DESKTOP_SESSION, SessionContext } from '../../session/sessionContext';
import {
  VIEWER, deferred, failure, installPeopleBackend, makeFaces, makeGroup, makePerson, makeQuestion, makeSpots, makeStatus,
  renderPeopleWindow, respond,
} from '../../test/peopleWindowFixtures';
import { PeopleWindow } from './PeopleWindow';
import { inBatches } from './peopleRequests';

// The owner's sections: "Who is this?" with the page of a group, "Is this also…?" and the hidden faces.

const anna = () => makePerson('p:a', 'Anna', makeFaces('a', 3));
const ben = () => makePerson('p:b', 'Ben', makeFaces('b', 2));
const three = () => [makeGroup('g1', 4, 3), makeGroup('g2', 3), makeGroup('g3', 2)];

let backend;
let spies;

const install = (over = {}) => {
  backend = installPeopleBackend({ people: [anna(), ben()], ...over });
  return backend;
};

beforeEach(() => {
  localStorage.clear();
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
const button = (name) => inDialog().getByRole('button', { name });
const findButton = (name) => inDialog().findByRole('button', { name });
const click = (name) => fireEvent.click(button(name));
const key = (name, options = {}) => fireEvent.keyDown(document.activeElement ?? document.body, { key: name, ...options });
const toastIs = (message) => waitFor(() => expect(spies.toast()?.message).toBe(message));
const field = () => inDialog().getByRole('combobox', { name: 'Name' });
const type = (text) => fireEvent.change(field(), { target: { value: text } });
// Enter in the field, as a browser does it: the key, then the form's submit unless the key was cancelled
const enter = (options = {}) => {
  if (fireEvent.keyDown(field(), { key: 'Enter', ...options })) fireEvent.submit(field().closest('form'));
};
const bodies = (path) => backend.of('POST', path).map((call) => call.body);
const idsIn = (element) => [...element.querySelectorAll('img')]
  .map((img) => decodeURIComponent(/faces\/([^/]+)\/crop/.exec(img.getAttribute('src'))[1]));
// The faces of the open group, by id
const groupFaces = () => idsIn(inDialog().getByRole('list', { name: 'Faces in this group' }));
const cards = () => inDialog().queryAllByRole('button', { name: /^Open group/ }).map((card) => card.dataset.groupId);
const tabTexts = () => inDialog().getAllByRole('tab').map((tab) => tab.textContent);

const openUnnamed = async (props = {}) => {
  spies = renderPeopleWindow({ startSection: 'unnamed', ...props });
  await findButton(/^Open group 1,/);
};
const openGroup = async (number = 1) => {
  click(new RegExp(`^Open group ${number},`));
  await inDialog().findByRole('list', { name: 'Faces in this group' });
};
const openQuestions = async () => {
  spies = renderPeopleWindow({ startSection: 'questions' });
  await findButton('Yes');
};
const asked = () => inDialog().getByRole('heading', { level: 3, name: /^Is this also \w/ }).textContent;
const shownGroup = () => idsIn(inDialog().getByRole('list', { name: 'New faces' }));

describe('the navigation', () => {
  it('has every section for the owner, with counts, and opens on the one asked for', async () => {
    install({ groups: three(), questions: [makeQuestion('q1', 'p:a')], status: makeStatus({ hidden: 7 }) });
    await openUnnamed();
    await waitFor(() => expect(tabTexts()).toEqual(['People2', 'Who is this?3', 'Is this also…?1', 'Hidden7']));
    expect(inDialog().getByRole('tab', { name: /Who is this/ }).getAttribute('aria-selected')).toBe('true');
  });

  it.each([['unnamed'], ['questions'], ['hidden']])('never shows %s to a viewer or a read-only copy', async (startSection) => {
    for (const options of [{ session: VIEWER }, { readOnly: true }]) {
      install({ groups: three(), questions: [makeQuestion('q1', 'p:a')], viewer: Boolean(options.session) });
      renderPeopleWindow({ startSection, ...options });
      await findButton(/^Anna/);
      expect(tabTexts()).toEqual(['People2']);
      for (const path of ['/people/groups', '/people/questions', '/people/hidden']) expect(backend.of('GET', path)).toEqual([]);
      cleanup();
    }
  });
});

describe('Who is this?', () => {
  it('leaves the cards where they are while faces are still being searched', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const scan = { total: 90, done: 40, failed: 0, pending: 50, state: 'running', reachable: true };
    install({ people: [], groups: three(), status: makeStatus({ scan }) });
    await openUnnamed();
    const asked = backend.of('GET', '/people/groups').length;
    await act(() => vi.advanceTimersByTimeAsync(12000));
    expect(backend.of('GET', '/people/groups')).toHaveLength(asked);
    vi.useRealTimers();
  });

  it('has the name field above the faces, where a toast does not cover it', async () => {
    install({ groups: three() });
    await openUnnamed();
    await openGroup();
    const field = inDialog().getByRole('combobox', { name: 'Name' });
    const faces = inDialog().getByRole('list', { name: 'Faces in this group' });
    expect(field.compareDocumentPosition(faces) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows the groups with up to four faces and their number', async () => {
    install({ groups: [makeGroup('g1', 6), makeGroup('g2', 2)] });
    await openUnnamed();
    expect(cards()).toEqual(['g1', 'g2']);
    expect(idsIn(button('Open group 1, 6 faces'))).toEqual(['g1-0', 'g1-1', 'g1-2', 'g1-3']);
  });

  it('ticks the sure faces, says that there are others, and ticks all or none', async () => {
    install({ groups: three() });
    await openUnnamed();
    await openGroup();
    expect(inDialog().getByText(/not ticked/)).toBeTruthy();
    const ticks = () => inDialog().getAllByRole('button', { name: /^Choose face/ }).map((tick) => tick.getAttribute('aria-pressed'));
    expect(ticks()).toEqual(['true', 'true', 'true', 'false']);
    click('Tick all');
    expect(ticks()).toEqual(['true', 'true', 'true', 'true']);
    click('Tick none');
    expect(ticks()).toEqual(['false', 'false', 'false', 'false']);
    expect(button('Tick at least one face').disabled).toBe(true);
    expect(button('Hide').disabled).toBe(true);
  });

  it('names the ticked faces with a new name, goes on to the next group, and Undo brings the group back', async () => {
    install({ groups: three() });
    await openUnnamed();
    await openGroup();
    expect(button('Name 3 faces').disabled).toBe(true);
    fireEvent.click(button('Choose face 3'));
    type('  Carla ');
    expect(button('Name 2 faces Carla').disabled).toBe(false);
    enter();
    // The next group is there at once, with an empty field
    await waitFor(() => expect(groupFaces()).toEqual(['g2-0', 'g2-1', 'g2-2']));
    expect(field().value).toBe('');
    expect(document.activeElement).toBe(field());
    await toastIs('2 faces named Carla');
    expect(bodies('/people/assign')).toEqual([{ face_ids: ['g1-0', 'g1-1'], name: 'Carla' }]);
    expect(spies.onChanged).toHaveBeenCalled();
    await act(async () => spies.undo());
    await toastIs('Undone');
    // Still on the group it was on; the list behind has the group again
    expect(groupFaces()).toEqual(['g2-0', 'g2-1', 'g2-2']);
    click('Back to the groups');
    await waitFor(() => expect(cards()).toEqual(['g1', 'g2', 'g3']));
  });

  it('adds to a person taken from the suggestions, with the arrows and Enter', async () => {
    install({ groups: three() });
    await openUnnamed();
    await openGroup();
    type('an');
    const option = await screen.findByRole('option', { name: /Anna/ });
    expect(option.textContent).toBe('Anna3 photos');
    expect(backend.of('GET', '/people/suggest').at(-1).query).toEqual({ q: 'an', limit: '8' });
    key('ArrowDown');
    expect(field().getAttribute('aria-activedescendant')).toBe(option.id);
    enter();
    expect(field().value).toBe('Anna');
    expect(screen.queryByRole('option')).toBeNull();
    expect(backend.posts()).toEqual([]);
    click('Add 3 faces to Anna');
    await toastIs('3 faces added to Anna');
    expect(bodies('/people/assign')).toEqual([{ face_ids: ['g1-0', 'g1-1', 'g1-2'], person_id: 'p:a' }]);
  });

  it('knows a typed name that is taken, whatever its case', async () => {
    install({ groups: three() });
    await openUnnamed();
    await openGroup();
    type('BEN');
    click('Add 3 faces to Ben');
    await toastIs('3 faces added to Ben');
    expect(bodies('/people/assign')[0].person_id).toBe('p:b');
  });

  it('does not submit while an input method composes', async () => {
    install({ groups: three() });
    await openUnnamed();
    await openGroup();
    type('小明');
    enter({ isComposing: true });
    enter({ keyCode: 229 });
    expect(backend.posts()).toEqual([]);
    enter();
    await toastIs('3 faces named 小明');
  });

  it('closes only the list of names with Esc, then the group, then the window', async () => {
    install({ groups: three() });
    await openUnnamed();
    await openGroup(2);
    type('a');
    await screen.findByRole('option', { name: /Anna/ });
    key('Escape');
    expect(screen.queryByRole('option')).toBeNull();
    expect(groupFaces()).toHaveLength(3);
    key('Escape');
    expect(inDialog().queryByTestId('group-page')).toBeNull();
    expect(cards()).toEqual(['g1', 'g2', 'g3']);
    expect(document.activeElement).toBe(button('Open group 2, 3 faces'));
    expect(spies.onClose).not.toHaveBeenCalled();
    key('Escape');
    expect(spies.onClose).toHaveBeenCalledTimes(1);
  });

  it('keeps the list in the page under the open group, so that it stays where it was', async () => {
    install({ groups: three() });
    await openUnnamed();
    const list = inDialog().getByRole('list', { name: 'Groups of faces' });
    await openGroup();
    expect(list.isConnected).toBe(true);
    click('Back to the groups');
    expect(inDialog().getByRole('list', { name: 'Groups of faces' })).toBe(list);
  });

  it('names one group after another and says that all is done', async () => {
    install({ groups: three() });
    await openUnnamed();
    await openGroup(3);
    type('Dora');
    enter();
    // After the last one in the list, the first that is left
    await waitFor(() => expect(groupFaces()[0]).toBe('g1-0'));
    type('Dora');
    enter();
    await waitFor(() => expect(groupFaces()[0]).toBe('g2-0'));
    // The unsure face of the first group is left, so it is in the list again
    type('Emil');
    enter();
    await waitFor(() => expect(groupFaces()).toEqual(['g1-3']));
    click('Tick all');
    type('Emil');
    enter();
    expect(await inDialog().findByText('All done!')).toBeTruthy();
    expect(inDialog().queryByTestId('group-page')).toBeNull();
    fireEvent.click(inDialog().getAllByRole('button', { name: 'People' }).at(-1));
    expect(await findButton(/^Emil/)).toBeTruthy();
  });

  it('opens a photo full size, with the photos of the group to step through', async () => {
    install({ groups: three() });
    await openUnnamed();
    await openGroup(2);
    click('Open the photo of face 2');
    const [picture, siblings] = spies.onOpenPicture.mock.calls[0];
    expect(picture).toMatchObject({ path: '/pictures/g2-1.jpg', name: 'g2-1.jpg', media_type: 'image' });
    expect(siblings.map((entry) => entry.path)).toEqual(['/pictures/g2-0.jpg', '/pictures/g2-1.jpg', '/pictures/g2-2.jpg']);
    expect(siblings).toContain(picture);
  });

  it('hides the ticked faces and goes on', async () => {
    install({ groups: three() });
    await openUnnamed();
    await openGroup();
    click('Hide');
    await waitFor(() => expect(groupFaces()[0]).toBe('g2-0'));
    await toastIs('3 faces hidden');
    expect(bodies('/people/hide')).toEqual([{ face_ids: ['g1-0', 'g1-1', 'g1-2'] }]);
    // The second click of a double click does nothing
    fireEvent.click(button('Hide'), { detail: 2 });
    expect(bodies('/people/hide')).toHaveLength(1);
  });

  it('hides a whole group from its card, and Undo brings it back', async () => {
    install({ groups: [makeGroup('g1', 6, 4), makeGroup('g2', 2)] });
    await openUnnamed();
    click('Actions for group 1');
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Hide these faces' }));
    expect(cards()).toEqual(['g2']);
    await toastIs('6 faces hidden');
    expect(bodies('/people/hide')[0].face_ids).toEqual(['g1-0', 'g1-1', 'g1-2', 'g1-3', 'g1-4', 'g1-5']);
    expect(document.activeElement).toBe(inDialog().getByRole('button', { name: /^Open group 1,/ }));
    await act(async () => spies.undo());
    await waitFor(() => expect(cards()).toEqual(['g1', 'g2']));
  });

  it('puts a refused change back, with what was typed and ticked', async () => {
    install({ groups: three() });
    await openUnnamed();
    await openGroup();
    fireEvent.click(button('Choose face 1'));
    type('Carla');
    const later = deferred();
    backend.on('POST /people/assign', () => later.promise);
    enter();
    await waitFor(() => expect(groupFaces()[0]).toBe('g2-0'));
    await act(async () => later.resolve(failure(503, 'unavailable')));
    await toastIs('Your people can\'t be saved right now. Try again in a moment.');
    await waitFor(() => expect(groupFaces()[0]).toBe('g1-0'));
    expect(field().value).toBe('Carla');
    expect(button('Choose face 1').getAttribute('aria-pressed')).toBe('false');
    click('Back to the groups');
    expect(cards()).toEqual(['g1', 'g2', 'g3']);
  });

  it('loads more groups and keeps them after a change', async () => {
    install({ groups: Array.from({ length: 70 }, (_, index) => makeGroup(`g${index}`, 2)) });
    await openUnnamed();
    expect(cards()).toHaveLength(60);
    click('Load more');
    await waitFor(() => expect(cards()).toHaveLength(70));
    await openGroup();
    click('Hide');
    await toastIs('2 faces hidden');
    click('Back to the groups');
    await waitFor(() => expect(cards()).toHaveLength(69));
  });

  it('loads again when the names were changed elsewhere, keeping the ticks', async () => {
    install({ groups: three() });
    const spiesLocal = { onClose: vi.fn() };
    const tree = (changeCount) => createElement(
      SessionContext.Provider,
      { value: DESKTOP_SESSION },
      createElement(
        ReplicaContext.Provider,
        { value: { readOnly: false, replica: null } },
        createElement(PeopleWindow, { isOpen: true, startSection: 'unnamed', changeCount, ...spiesLocal }),
      ),
    );
    const view = render(tree(2));
    await findButton(/^Open group 1,/);
    await openGroup();
    fireEvent.click(button('Choose face 1'));
    const before = backend.of('GET', '/people/list').length;
    backend.groups = [makeGroup('g1', 5, 5)];
    view.rerender(tree(3));
    await waitFor(() => expect(groupFaces()).toHaveLength(5));
    expect(backend.of('GET', '/people/list').length).toBe(before + 1);
    expect(button('Choose face 1').getAttribute('aria-pressed')).toBe('false');
  });

  it('says so when a group is gone', async () => {
    install({ groups: three() });
    await openUnnamed();
    backend.on('GET /people/groups/g3', () => failure(404, 'not_found'));
    click(/^Open group 3,/);
    expect(await inDialog().findByText('These faces aren\'t waiting for a name any more.')).toBeTruthy();
    click('Back to the groups');
  });

  it('says that there is nothing to name, or that faces are still searched', async () => {
    install();
    spies = renderPeopleWindow({ startSection: 'unnamed' });
    expect(await inDialog().findByText('No faces to name right now')).toBeTruthy();
    cleanup();
    install({ status: makeStatus({ scan: { state: 'running', total: 10, done: 1, failed: 0, pending: 9 } }) });
    renderPeopleWindow({ startSection: 'unnamed' });
    expect(await inDialog().findByText(/still looking for faces/)).toBeTruthy();
  });

  it('says so when the groups can not be loaded, and tries again', async () => {
    install({ groups: three() });
    backend.on('GET /people/groups', () => failure(409, 'not_ready'));
    spies = renderPeopleWindow({ startSection: 'unnamed' });
    expect(await inDialog().findByText('People in photos isn\'t ready yet. Try again in a moment.')).toBeTruthy();
    delete backend.handlers['GET /people/groups'];
    click('Retry');
    expect(await findButton(/^Open group 1,/)).toBeTruthy();
  });

  it('speaks Chinese', async () => {
    await act(() => i18n.changeLanguage('zh-CN'));
    install({ groups: three() });
    renderPeopleWindow({ startSection: 'unnamed' });
    const window = within(await screen.findByRole('dialog', { name: '人物' }));
    fireEvent.click(await window.findByRole('button', { name: '打开第 1 组，4 张人脸' }));
    await window.findByRole('list', { name: '这一组的人脸' });
    const name = window.getByRole('combobox', { name: '名字' });
    fireEvent.change(name, { target: { value: '小明' } });
    expect(window.getByRole('button', { name: '把 3 张人脸命名为 小明' })).toBeTruthy();
    fireEvent.change(name, { target: { value: 'Anna' } });
    expect(window.getByRole('button', { name: '把 3 张人脸添加到 Anna' })).toBeTruthy();
  });
});

describe('Is this also…?', () => {
  const questions = () => [makeQuestion('q1', 'p:a', 3), makeQuestion('q2', 'p:b'), makeQuestion('q3', 'p:a')];

  it('shows one question with the faces of both sides and the progress', async () => {
    install({ questions: questions() });
    await openQuestions();
    expect(asked()).toBe('Is this also Anna?');
    expect(inDialog().getByText('1 of 3')).toBeTruthy();
    expect(idsIn(inDialog().getByRole('list', { name: 'Faces of Anna' }))).toEqual(['a-0', 'a-1', 'a-2']);
    expect(shownGroup()).toEqual(['q1-0', 'q1-1', 'q1-2']);
    expect(inDialog().getByText('Question 1 of 3: Is this also Anna?')).toBeTruthy();
  });

  it('adds the whole group with Yes, shows the next at once, and Undo brings the question back', async () => {
    install({ questions: questions() });
    await openQuestions();
    click('Yes');
    expect(asked()).toBe('Is this also Ben?');
    expect(inDialog().getByText('2 of 3')).toBeTruthy();
    await toastIs('3 faces added to Anna');
    expect(bodies('/people/assign')).toEqual([{ face_ids: ['q1-0', 'q1-1', 'q1-2'], person_id: 'p:a' }]);
    await waitFor(() => expect(inDialog().getByText('2 of 3')).toBeTruthy());
    await act(async () => spies.undo());
    await waitFor(() => expect(shownGroup()).toEqual(['q1-0', 'q1-1', 'q1-2']));
    expect(inDialog().getByText('1 of 3')).toBeTruthy();
  });

  it('refuses with No, and the same group can be asked about for another person', async () => {
    install({ questions: questions() });
    await openQuestions();
    backend.on('POST /people/refuse', () => {
      backend.questions = [makeQuestion('q1', 'p:b', 3), ...backend.questions.slice(1)];
      return respond({ undo: '1'.repeat(32) });
    });
    click('No');
    expect(asked()).toBe('Is this also Ben?');
    await toastIs('Noted: 3 faces are not Anna');
    expect(bodies('/people/refuse')).toEqual([{ face_ids: ['q1-0', 'q1-1', 'q1-2'], person_id: 'p:a' }]);
    await waitFor(() => expect(inDialog().getByText('2 of 4')).toBeTruthy());
    expect(shownGroup()).toEqual(['q2-0', 'q2-1']);
  });

  it('puts a skipped question at the end without sending anything', async () => {
    install({ questions: questions() });
    await openQuestions();
    click('I\'m not sure');
    expect(shownGroup()[0]).toBe('q2-0');
    expect(inDialog().getByText('2 of 3')).toBeTruthy();
    click('I\'m not sure');
    expect(shownGroup()[0]).toBe('q3-0');
    expect(inDialog().getByText('3 of 3')).toBeTruthy();
    click('I\'m not sure');
    expect(shownGroup()[0]).toBe('q1-0');
    expect(inDialog().getByText('1 of 3')).toBeTruthy();
    expect(backend.posts()).toEqual([]);
  });

  it('answers with Y, N and the right arrow, but not while a key is held or with a modifier', async () => {
    install({ questions: questions() });
    await openQuestions();
    key('y', { repeat: true });
    key('y', { ctrlKey: true });
    key('x');
    expect(backend.posts()).toEqual([]);
    key('ArrowRight');
    expect(shownGroup()[0]).toBe('q2-0');
    key('y');
    expect(shownGroup()[0]).toBe('q3-0');
    await toastIs('2 faces added to Ben');
    key('N');
    await toastIs('Noted: 2 faces are not Anna');
    expect(shownGroup()[0]).toBe('q1-0');
    expect(button('I\'m not sure').disabled).toBe(true);
  });

  it('asks for all the faces of a large group before Yes', async () => {
    install({ questions: [makeQuestion('q1', 'p:a', 20)] });
    await openQuestions();
    expect(shownGroup()).toHaveLength(12);
    expect(button('and 8 more')).toBeTruthy();
    expect(backend.of('GET', '/people/groups/q1')).toHaveLength(1);
    click('Yes');
    await toastIs('20 faces added to Anna');
    expect(bodies('/people/assign')[0].face_ids).toHaveLength(20);
    expect(backend.of('GET', '/people/groups/q1')).toHaveLength(1);
  });

  it('keeps the question when the faces of a large group can not be loaded', async () => {
    install({ questions: [makeQuestion('q1', 'p:a', 20), makeQuestion('q2', 'p:b')] });
    backend.on('GET /people/groups/q1', () => failure(503, 'unavailable'));
    await openQuestions();
    click('Yes');
    await toastIs('Your people can\'t be saved right now. Try again in a moment.');
    expect(shownGroup()[0]).toBe('q1-0');
    expect(backend.posts()).toEqual([]);
  });

  it('puts a refused answer back', async () => {
    install({ questions: questions() });
    await openQuestions();
    backend.on('POST /people/assign', () => failure(503, 'unavailable'));
    click('Yes');
    await toastIs('Your people can\'t be saved right now. Try again in a moment.');
    expect(shownGroup()[0]).toBe('q1-0');
    expect(inDialog().getByText('1 of 3')).toBeTruthy();
  });

  it('prepares the next questions', async () => {
    install({ questions: [makeQuestion('q1', 'p:a'), makeQuestion('q2', 'p:b', 15), makeQuestion('q3', 'p:a', 15)] });
    await openQuestions();
    await waitFor(() => expect(backend.of('GET', '/people/groups/q3')).toHaveLength(1));
    expect(backend.of('GET', '/people/groups/q2')).toHaveLength(1);
    expect(backend.of('GET', '/people/groups/q1')).toEqual([]);
  });

  it('opens the group with the person filled in, and goes back to the next question after naming', async () => {
    install({ questions: questions() });
    await openQuestions();
    click('Look at the faces');
    await inDialog().findByRole('list', { name: 'Faces in this group' });
    expect(field().value).toBe('Anna');
    fireEvent.click(button('Choose face 1'));
    key('Escape');
    expect(asked()).toBe('Is this also Anna?');
    expect(document.activeElement).toBe(inDialog().getByRole('heading', { level: 3, name: 'Is this also Anna?' }));
    click('Look at the faces');
    await inDialog().findByRole('list', { name: 'Faces in this group' });
    click('Add 3 faces to Anna');
    expect(asked()).toBe('Is this also Ben?');
    expect(inDialog().queryByTestId('group-page')).toBeNull();
    await toastIs('3 faces added to Anna');
  });

  it('ends with the ways on', async () => {
    install({ questions: [makeQuestion('q1', 'p:a')], groups: three() });
    await openQuestions();
    click('Yes');
    expect(await inDialog().findByText('That was every question')).toBeTruthy();
    click('Who is this?');
    expect(await findButton(/^Open group 1,/)).toBeTruthy();
  });

  it('says when there is no question at all', async () => {
    install();
    spies = renderPeopleWindow({ startSection: 'questions' });
    expect(await inDialog().findByText('No questions right now')).toBeTruthy();
    expect(inDialog().queryByRole('button', { name: 'Who is this?' })).toBeNull();
    fireEvent.click(inDialog().getAllByRole('button', { name: 'People' }).at(-1));
    expect(await findButton(/^Anna/)).toBeTruthy();
  });

  it('loads the next page before the questions run out', async () => {
    install({ questions: Array.from({ length: 63 }, (_, index) => makeQuestion(`q${index}`, 'p:a')) });
    await openQuestions();
    expect(inDialog().getByText('1 of 63')).toBeTruthy();
    const offsets = () => backend.of('GET', '/people/questions').map((call) => call.query.offset);
    for (let index = 0; index < 55; index += 1) click('I\'m not sure');
    expect(offsets()).toEqual(['0']);
    click('I\'m not sure');
    await waitFor(() => expect(offsets()).toEqual(['0', '60']));
    for (let index = 0; index < 4; index += 1) click('I\'m not sure');
    expect(shownGroup()[0]).toBe('q60-0');
  });

  it('speaks Chinese', async () => {
    await act(() => i18n.changeLanguage('zh-CN'));
    install({ questions: questions() });
    renderPeopleWindow({ startSection: 'questions' });
    const window = within(await screen.findByRole('dialog', { name: '人物' }));
    expect(await window.findByRole('heading', { name: '这也是 Anna 吗？' })).toBeTruthy();
    for (const name of ['是', '不是', '不确定', '查看这些人脸']) expect(window.getByRole('button', { name })).toBeTruthy();
  });
});

describe('Hidden', () => {
  it('shows the hidden faces, opens a photo, and shows the ticked ones again with Undo', async () => {
    install({ hidden: makeSpots('h', 3), status: makeStatus({ hidden: 3 }) });
    spies = renderPeopleWindow({ startSection: 'hidden' });
    await findButton('Open the photo of hidden face 1');
    const faces = () => idsIn(inDialog().getByRole('list', { name: 'Hidden faces' }));
    click('Open the photo of hidden face 2');
    expect(spies.onOpenPicture.mock.calls[0][0].path).toBe('/pictures/h-1.jpg');
    expect(inDialog().queryByRole('button', { name: 'Show again' })).toBeNull();
    click('Choose face 1');
    click('Choose face 3');
    click('Show again');
    expect(faces()).toEqual(['h-1']);
    await toastIs('2 faces shown again');
    expect(bodies('/people/unhide')).toEqual([{ face_ids: ['h-0', 'h-2'] }]);
    await act(async () => spies.undo());
    await waitFor(() => expect(faces()).toEqual(['h-0', 'h-1', 'h-2']));
  });

  it('puts the faces back when the server refuses, and says when there is none', async () => {
    install({ hidden: makeSpots('h', 1) });
    spies = renderPeopleWindow({ startSection: 'hidden' });
    await findButton('Open the photo of hidden face 1');
    backend.on('POST /people/unhide', () => failure(503, 'unavailable'));
    click('Choose face 1');
    click('Show again');
    await toastIs('Your people can\'t be saved right now. Try again in a moment.');
    expect(await findButton('Open the photo of hidden face 1')).toBeTruthy();
    delete backend.handlers['POST /people/unhide'];
    click('Choose face 1');
    click('Show again');
    expect(await inDialog().findByText('No faces are hidden.')).toBeTruthy();
  });
});

describe('inBatches', () => {
  const ids = Array.from({ length: 4500 }, (_, index) => `f${index}`);

  it('sends 2,000 faces at a time and gathers the undo tokens', async () => {
    const send = vi.fn(async () => ({ ok: true, data: { person: { id: 'p:x' }, undo: `u${send.mock.calls.length}` } }));
    const result = await inBatches(ids, send);
    expect(send.mock.calls.map(([batch]) => batch.length)).toEqual([2000, 2000, 500]);
    expect(send.mock.calls[0][1]).toBeUndefined();
    expect(send.mock.calls[1][1]).toEqual({ id: 'p:x' });
    expect(result.data.undo).toEqual(['u1', 'u2', 'u3']);
  });

  it('undoes what was done when a later part is refused', async () => {
    install();
    backend.on('POST /people/undo', () => respond({ ok: true }));
    let calls = 0;
    const result = await inBatches(ids, async () => {
      calls += 1;
      return calls < 3 ? { ok: true, data: { undo: `u${calls}` } } : { ok: false, code: 'unavailable' };
    });
    expect(result.ok).toBe(false);
    expect(bodies('/people/undo')).toEqual([{ undo: 'u2' }, { undo: 'u1' }]);
  });
});
