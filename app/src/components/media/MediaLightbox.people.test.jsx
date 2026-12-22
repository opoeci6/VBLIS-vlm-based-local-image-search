import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { resetEscapeKeyForTests } from '../../hooks/useEscapeKey';
import { PeopleReadyContext } from '../../session/peopleContext';
import { NO_REPLICA, ReplicaContext } from '../../session/replicaContext';
import { DESKTOP_SESSION, SessionContext } from '../../session/sessionContext';
import {
  ANNA, BEN, SAMPLE_FACES, layOut, makeFace, makeViewerBackend, reply,
} from '../../test/peopleViewerFixtures';
import { MediaLightbox } from './MediaLightbox';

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

const image = (id, path, people) => ({ id, path, media_type: 'image', score: 0.8, people });
const A = image('/pics/a.jpg', '/pics/a.jpg', [{ ...ANNA, source: 'auto' }]);
const B = image('/pics/b.jpg', '/pics/b.jpg', [{ ...BEN, source: 'you' }]);
const C = image('/pics/c.jpg', '/pics/c.jpg', undefined);
const VIDEO = { id: 9, path: '/v/clip.mp4', media_type: 'video', timestamp_seconds: 5, score: 0.5, people: [{ ...ANNA, source: 'you' }] };
const VIEWER = { ...DESKTOP_SESSION, mode: 'network', role: 'viewer', isOwner: false, may: (name) => name === 'people' };

let backend;
let spies;
let controls;
let resizeCallbacks;

beforeEach(() => {
  backend = makeViewerBackend({
    photos: { '/pics/a.jpg': SAMPLE_FACES(), '/pics/b.jpg': [makeFace('f-ben', [0.4, 0.4, 0.2, 0.3], { person: BEN, source: 'you' })] },
  });
  vi.stubGlobal('fetch', vi.fn(async (url, init) => {
    const answer = backend.answer(url, init);
    if (answer === null) throw new Error(`unexpected request to ${url}`);
    return answer;
  }));
  resizeCallbacks = new Set();
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback) { this.callback = callback; }
    observe() { resizeCallbacks.add(this.callback); }
    disconnect() { resizeCallbacks.delete(this.callback); }
  });
  spies = {
    setToast: vi.fn(), onShowPerson: vi.fn(), onOpenPerson: vi.fn(), onPeopleEdited: vi.fn(), onPeopleChanged: vi.fn(),
    onFindSimilar: vi.fn(),
  };
  controls = {};
});

afterEach(() => {
  cleanup();
  resetEscapeKeyForTests();
  vi.unstubAllGlobals();
});

const Harness = ({ items, start = 0, ready = true, session = DESKTOP_SESSION, readOnly = false, uiTheme = 'modern' }) => {
  const [selected, setSelected] = useState(items[start]);
  const [revision, setRevision] = useState(0);
  controls.select = setSelected;
  controls.changedElsewhere = () => setRevision((value) => value + 1);
  controls.selected = selected;
  return (
    <SessionContext.Provider value={session}>
      <ReplicaContext.Provider value={{ ...NO_REPLICA, readOnly }}>
        <PeopleReadyContext.Provider value={ready}>
          <MediaLightbox
            selectedImage={selected}
            setSelectedImage={setSelected}
            uiTheme={uiTheme}
            navItems={items}
            peopleRevision={revision}
            {...spies}
          />
        </PeopleReadyContext.Provider>
      </ReplicaContext.Provider>
    </SessionContext.Provider>
  );
};

// A landscape photo of 800 x 600 in a box of 1000 x 600: drawn from x = 100
const LAYOUT = { box: { left: 0, top: 40, width: 1000, height: 600 }, natural: { width: 800, height: 600 } };

const photo = () => screen.getByAltText('Full size result');
const chips = () => screen.queryAllByTestId('lightbox-person').map((chip) => chip.textContent);
const showButton = () => screen.getByRole('button', { name: 'Show faces' });
const frames = () => screen.queryAllByTestId('face-frame');
const frame = (name) => screen.getByRole('button', { name: new RegExp(`^Face \\d+ of \\d+: ${name}$`) });
const panel = () => screen.queryByRole('dialog');
const inPanel = () => within(screen.getByRole('dialog'));
const layer = () => screen.queryByTestId('face-layer');
const lastToast = () => spies.setToast.mock.calls.at(-1)[0];
const styleOf = (element) => Object.fromEntries(['left', 'top', 'width', 'height'].map((key) => [key, element.style[key]]));

const open = async (props = {}, { show = true } = {}) => {
  const view = render(<Harness items={[A, B, C]} {...props} />);
  const layout = layOut(photo(), LAYOUT);
  if (show) {
    fireEvent.click(showButton());
    await waitFor(() => expect(frames().length).toBeGreaterThan(0));
  }
  return { ...view, layout };
};

describe('the people under the photo', () => {
  it('shows the names of the result, those VBLIS found looking different, without any request', () => {
    render(<Harness items={[image('/x', '/x', [{ ...ANNA, source: 'auto' }, { ...BEN, source: 'you' }])]} />);
    expect(chips()).toEqual(['Anna', 'Ben']);
    const [anna, ben] = screen.getAllByTestId('lightbox-person');
    expect(anna.getAttribute('title')).toBe('found by VBLIS');
    expect(anna.getAttribute('data-source')).toBe('auto');
    expect(anna.className).toContain('border-dotted');
    expect(ben.getAttribute('title')).toBeNull();
    expect(ben.className).not.toContain('border-dotted');
    expect(showButton().getAttribute('aria-pressed')).toBe('false');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a click on a name shows that person', () => {
    render(<Harness items={[A]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Anna' }));
    expect(spies.onShowPerson).toHaveBeenCalledWith({ ...ANNA, source: 'auto' });
  });

  it.each([
    ['while people are not ready', { ready: false }],
    ['for a video', { items: [VIDEO] }],
    ['for a file of the folder window', { items: [{ ...A, isBrowsing: true }] }],
  ])('has nothing %s', (_name, props) => {
    render(<Harness items={[A]} {...props} />);
    expect(screen.queryByTestId('lightbox-person')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show faces' })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('offers "Show faces" to the owner for a photo without names, and not to a viewer', () => {
    render(<Harness items={[C]} />);
    expect(showButton()).toBeTruthy();
    cleanup();
    render(<Harness items={[C]} session={VIEWER} />);
    expect(screen.queryByRole('button', { name: 'Show faces' })).toBeNull();
  });
});

describe('frames over the photo', () => {
  it('lie over the drawn picture, with a look for each kind of face', async () => {
    await open();
    expect(styleOf(layer())).toEqual({ left: '100px', top: '40px', width: '800px', height: '600px' });
    expect(backend.of('GET', '/people/in-photo')[0].query.get('path')).toBe('/pics/a.jpg');
    expect(frames().map((entry) => entry.getAttribute('aria-label'))).toEqual([
      'Face 1 of 4: Anna', 'Face 2 of 4: no name yet', 'Face 3 of 4: no name yet', 'Face 4 of 4: hidden',
    ]);
    expect(frames().map((entry) => entry.dataset.kind)).toEqual(['named', 'unnamed', 'unclear', 'hidden']);
    expect(styleOf(frame('Anna'))).toEqual({ left: '10%', top: '20%', width: '10%', height: '15%' });
    expect(within(frame('Anna')).getByTestId('face-label').textContent).toBe('Anna');
    expect(within(frames()[1]).getByTestId('face-label').textContent).toBe('?');
    expect(within(frames()[2]).queryByTestId('face-label')).toBeNull();
    expect(frames()[1].className).toContain('border-dashed');
    // Without it the Terminal theme paints the frame over the face
    for (const entry of frames()) expect(entry.classList.contains('face-frame')).toBe(true);
    expect(layer().className).toContain('pointer-events-none');
    expect(frame('Anna').className).toContain('pointer-events-auto');
    expect(showButton().getAttribute('aria-pressed')).toBe('true');
  });

  it('show hidden faces only while the pointer is over the photo', async () => {
    await open();
    layer().getBoundingClientRect = () => ({ left: 100, top: 40, width: 800, height: 600 });
    const hidden = () => frame('hidden');
    expect(hidden().className).toContain('opacity-0');
    expect(hidden().className).not.toContain('pointer-events-auto');
    act(() => { fireEvent.pointerMove(window, { clientX: 500, clientY: 300 }); });
    expect(hidden().className).not.toContain('opacity-0 ');
    expect(hidden().className).toContain('pointer-events-auto');
    act(() => { fireEvent.pointerMove(window, { clientX: 20, clientY: 300 }); });
    expect(hidden().className).toContain('opacity-0');
  });

  it('follow the size of the photo and wait for the picture of the next one', async () => {
    const { layout } = await open();
    // The window became narrow: a portrait box around the same landscape photo
    layout.box = { left: 0, top: 80, width: 375, height: 500 };
    act(() => { resizeCallbacks.forEach((callback) => callback([])); });
    expect(styleOf(layer())).toEqual({ left: '0px', top: '189.375px', width: '375px', height: '281.25px' });

    layout.loading();
    act(() => controls.select(B));
    expect(layer()).toBeNull();
    await waitFor(() => expect(backend.of('GET', '/people/in-photo')).toHaveLength(2));
    expect(layer()).toBeNull();
    layout.box = { left: 0, top: 0, width: 600, height: 600 };
    layout.natural = { width: 500, height: 1000 };
    layout.load();
    await waitFor(() => expect(frames()).toHaveLength(1));
    expect(styleOf(layer())).toEqual({ left: '150px', top: '0px', width: '300px', height: '600px' });
    expect(showButton().getAttribute('aria-pressed')).toBe('true');
  });

  it('go away when the button is pressed again', async () => {
    await open();
    fireEvent.click(showButton());
    expect(layer()).toBeNull();
    expect(chips()).toEqual(['Anna']);
  });

  it('says when a photo has no faces, and when they can not be read', async () => {
    render(<Harness items={[C]} />);
    fireEvent.click(showButton());
    expect(await screen.findByText('No faces found in this photo.')).toBeTruthy();
    cleanup();
    backend.handlers['GET /people/in-photo'] = () => reply({ detail: 'no', code: 'not_ready' }, 409);
    render(<Harness items={[C]} />);
    fireEvent.click(showButton());
    expect(await screen.findByText('Couldn\'t show the faces of this photo.')).toBeTruthy();
  });

  it('leave swipes, arrows, the backdrop and Find similar working', async () => {
    const { container } = await open();
    const overlay = container.firstChild;
    const touch = { pointerType: 'touch', pointerId: 1 };
    // A swipe that starts on a frame
    fireEvent.pointerDown(frame('Anna'), { ...touch, clientX: 300, clientY: 200 });
    fireEvent.pointerUp(overlay, { ...touch, clientX: 100, clientY: 205 });
    expect(controls.selected.path).toBe('/pics/b.jpg');
    // The click that ends the swipe is swallowed
    fireEvent.click(overlay);
    expect(controls.selected.path).toBe('/pics/b.jpg');
    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(controls.selected.path).toBe('/pics/a.jpg');
    await waitFor(() => expect(frames()).toHaveLength(4));
    // Past the moment in which the click that ends a swipe is swallowed
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 1000);
    fireEvent.click(screen.getByRole('button', { name: 'Find similar' }));
    expect(spies.onFindSimilar).toHaveBeenCalledWith(A);
    fireEvent.mouseDown(overlay);
    fireEvent.click(overlay);
    vi.useRealTimers();
    expect(controls.selected).toBeNull();
  });

  it('a viewer sees named faces only, and a click shows that person', async () => {
    backend = makeViewerBackend({ photos: backend.photos, viewer: true });
    await open({ session: VIEWER });
    expect(frames().map((entry) => entry.getAttribute('aria-label'))).toEqual(['Face 1 of 1: Anna']);
    expect(frame('Anna').getAttribute('aria-haspopup')).toBeNull();
    fireEvent.click(frame('Anna'));
    expect(spies.onShowPerson).toHaveBeenCalledWith(ANNA);
    expect(panel()).toBeNull();
  });

  it('on a read-only copy the owner gets no panel either', async () => {
    await open({ readOnly: true });
    expect(frames()).toHaveLength(1);
    fireEvent.click(frame('Anna'));
    expect(panel()).toBeNull();
    expect(spies.onShowPerson).toHaveBeenCalledWith(ANNA);
  });
});

describe('the panel of a face', () => {
  it('of a face VBLIS named: yes, not, open and hide', async () => {
    await open();
    fireEvent.click(frame('Anna'));
    expect(panel().getAttribute('aria-label')).toBe('Face 1 of 4: Anna');
    expect(inPanel().getByText('Anna, found by VBLIS')).toBeTruthy();
    expect(inPanel().getAllByRole('button').map((button) => button.textContent)).toEqual([
      '', 'Yes, this is Anna', 'This is not Anna', 'Open Anna', 'Hide this face',
    ]);
    fireEvent.click(inPanel().getByRole('button', { name: 'Open Anna' }));
    expect(spies.onOpenPerson).toHaveBeenCalledWith(ANNA.id);
  });

  it('a confirmed face has no "Yes"', async () => {
    await open();
    act(() => controls.select(B));
    await waitFor(() => expect(frames()).toHaveLength(1));
    fireEvent.click(frame('Ben'));
    expect(inPanel().getByText('Ben, confirmed by you')).toBeTruthy();
    expect(inPanel().queryByRole('button', { name: 'Yes, this is Ben' })).toBeNull();
  });

  it('"Yes" confirms: at once on screen, then the results behind, with Undo', async () => {
    await open();
    fireEvent.click(frame('Anna'));
    fireEvent.click(inPanel().getByRole('button', { name: 'Yes, this is Anna' }));
    expect(panel()).toBeNull();
    expect(screen.getByTestId('lightbox-person').dataset.source).toBe('you');
    await waitFor(() => expect(spies.onPeopleChanged).toHaveBeenCalledWith('/pics/a.jpg', [{ ...ANNA, source: 'you' }]));
    expect(backend.posts()).toEqual([['/people/assign', { face_ids: ['f-anna'], person_id: ANNA.id }]]);
    expect(spies.onPeopleEdited).toHaveBeenCalledTimes(1);
    expect(lastToast().message).toBe('1 face confirmed as Anna');

    await act(async () => { lastToast().action.onClick(); });
    await waitFor(() => expect(screen.getByTestId('lightbox-person').dataset.source).toBe('auto'));
    expect(backend.posts().at(-1)).toEqual(['/people/undo', { undo: 'undo-1' }]);
    await waitFor(() => expect(spies.onPeopleChanged).toHaveBeenLastCalledWith('/pics/a.jpg', [{ ...ANNA, source: 'auto' }]));
    expect(spies.onPeopleEdited).toHaveBeenCalledTimes(2);
  });

  it('"This is not Anna" takes the name away, and puts it back when it fails', async () => {
    let answer;
    backend.handlers['POST /people/refuse'] = () => new Promise((resolve) => { answer = resolve; });
    await open();
    fireEvent.click(frame('Anna'));
    fireEvent.click(inPanel().getByRole('button', { name: 'This is not Anna' }));
    expect(chips()).toEqual([]);
    expect(frames()[0].getAttribute('aria-label')).toBe('Face 1 of 4: no name yet');
    await act(async () => answer(reply({ detail: 'no', code: 'unavailable' }, 503)));
    expect(chips()).toEqual(['Anna']);
    expect(frame('Anna')).toBeTruthy();
    expect(lastToast().type).toBe('error');
    expect(spies.onPeopleEdited).not.toHaveBeenCalled();
  });

  it('"Hide this face" hides it, and "Show again" brings it back', async () => {
    await open();
    fireEvent.click(frame('Anna'));
    fireEvent.click(inPanel().getByRole('button', { name: 'Hide this face' }));
    await waitFor(() => expect(lastToast().message).toBe('1 face hidden'));
    expect(chips()).toEqual([]);
    const hidden = () => screen.getByRole('button', { name: 'Face 1 of 4: hidden' });
    fireEvent.click(hidden());
    expect(inPanel().getByText('This face is hidden.')).toBeTruthy();
    fireEvent.click(inPanel().getByRole('button', { name: 'Show again' }));
    await waitFor(() => expect(lastToast().message).toBe('The face is shown again'));
    expect(backend.posts()).toEqual([
      ['/people/hide', { face_ids: ['f-anna'] }],
      ['/people/unhide', { face_ids: ['f-anna'] }],
    ]);
  });

  it('of an unnamed face: a guess is one click', async () => {
    await open();
    fireEvent.click(frames()[1]);
    expect(inPanel().getByText('Who is this?')).toBeTruthy();
    fireEvent.click(inPanel().getByRole('button', { name: 'Ben?' }));
    expect(chips()).toEqual(['Anna', 'Ben']);
    await waitFor(() => expect(lastToast().message).toBe('1 face confirmed as Ben'));
    expect(backend.posts()).toEqual([['/people/assign', { face_ids: ['f-who'], person_id: BEN.id }]]);
  });

  it('of an unnamed face: a new name, and Enter of a composing input method does not submit', async () => {
    await open();
    fireEvent.click(frames()[1]);
    const field = inPanel().getByRole('combobox', { name: 'Name' });
    fireEvent.change(field, { target: { value: '小明' } });
    fireEvent.keyDown(field, { key: 'Enter', keyCode: 229 });
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true });
    expect(backend.posts()).toEqual([]);
    expect(panel()).toBeTruthy();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(panel()).toBeNull();
    await waitFor(() => expect(chips()).toEqual(['Anna', '小明']));
    expect(backend.posts()).toEqual([['/people/assign', { face_ids: ['f-who'], name: '小明' }]]);
    await waitFor(() => expect(spies.onPeopleChanged).toHaveBeenCalled());
  });

  it('suggests the known people, and a known name typed in another case goes by id', async () => {
    await open();
    fireEvent.click(frames()[1]);
    const field = inPanel().getByRole('combobox', { name: 'Name' });
    await waitFor(() => expect(backend.of('GET', '/people/list')).toHaveLength(1));
    fireEvent.change(field, { target: { value: 'ann' } });
    expect(await screen.findByRole('option', { name: /Anna/ })).toBeTruthy();
    fireEvent.change(field, { target: { value: 'ANNA' } });
    fireEvent.click(inPanel().getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(backend.posts()).toEqual([['/people/assign', { face_ids: ['f-who'], person_id: ANNA.id }]]));
  });

  it('Esc closes the list, then the panel, then the view', async () => {
    await open();
    fireEvent.click(frames()[1]);
    await waitFor(() => expect(backend.of('GET', '/people/list')).toHaveLength(1));
    const field = inPanel().getByRole('combobox', { name: 'Name' });
    fireEvent.change(field, { target: { value: 'a' } });
    expect(await screen.findByRole('listbox')).toBeTruthy();
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(panel()).toBeTruthy();
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(panel()).toBeNull();
    expect(controls.selected).toBeTruthy();
    expect(document.activeElement).toBe(frames()[1]);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(controls.selected).toBeNull();
  });

  it('a click beside it closes the panel only, and another photo closes it too', async () => {
    await open();
    fireEvent.click(frame('Anna'));
    fireEvent.click(screen.getByTestId('face-panel-backdrop'));
    expect(panel()).toBeNull();
    expect(controls.selected).toBeTruthy();
    fireEvent.click(frame('Anna'));
    act(() => controls.select(B));
    expect(panel()).toBeNull();
  });

  it('is a popover beside the frame on a wide screen', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    await open();
    frame('Anna').getBoundingClientRect = () => ({ left: 180, right: 260, top: 160 });
    fireEvent.click(frame('Anna'));
    expect(panel().style.left).toBe('268px');
    expect(panel().style.width).toBe('288px');
  });

  it('reads the faces again after a change made elsewhere', async () => {
    await open();
    backend.photos['/pics/a.jpg'][0].person = { id: ANNA.id, name: 'Anna Lee' };
    act(() => controls.changedElsewhere());
    await waitFor(() => expect(chips()).toEqual(['Anna Lee']));
    expect(frame('Anna Lee')).toBeTruthy();
  });
});
