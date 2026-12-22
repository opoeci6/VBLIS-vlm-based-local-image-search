import { describe, expect, it } from 'vitest';
import { LABEL_HEIGHT, clampBox, drawnRect, labelWidth, placeLabels } from './faceGeometry';

const box = (left, top, width, height) => ({ left, top, width, height });

describe('drawnRect', () => {
  it.each([
    ['a landscape photo in a wide box: bars at the sides', box(0, 0, 1000, 400), { width: 800, height: 400 }, box(100, 0, 800, 400)],
    ['a landscape photo in a tall box: bars above and below', box(0, 50, 400, 600), { width: 800, height: 400 }, box(0, 250, 400, 200)],
    ['a portrait photo in a wide box', box(10, 20, 900, 600), { width: 300, height: 600 }, box(310, 20, 300, 600)],
    ['a portrait photo in a tall box', box(0, 0, 300, 900), { width: 600, height: 1200 }, box(0, 150, 300, 600)],
    ['a square photo in a wide box', box(0, 0, 800, 500), { width: 100, height: 100 }, box(150, 0, 500, 500)],
    ['a square photo in a tall box', box(0, 0, 375, 500), { width: 2000, height: 2000 }, box(0, 62.5, 375, 375)],
  ])('%s', (_name, element, natural, expected) => {
    expect(drawnRect(element, natural)).toEqual(expected);
  });

  it('is null while the element or the picture has no size', () => {
    expect(drawnRect(box(0, 0, 0, 100), { width: 10, height: 10 })).toBeNull();
    expect(drawnRect(box(0, 0, 100, 100), { width: 0, height: 0 })).toBeNull();
  });
});

describe('clampBox', () => {
  it('cuts a box that sticks out of the photo', () => {
    expect(clampBox([-0.05, 0.9, 0.2, 0.3])).toEqual({ x: 0, y: 0.9, w: expect.closeTo(0.15), h: expect.closeTo(0.1) });
  });
});

describe('labelWidth', () => {
  it('counts a Chinese character wider than a Latin one, and stops at the widest label', () => {
    expect(labelWidth('小明')).toBeGreaterThan(labelWidth('ab'));
    expect(labelWidth('a'.repeat(80))).toBe(160);
  });
});

describe('placeLabels', () => {
  const size = { width: 400, height: 300 };
  const face = (id, left, top, width = 40, height = 50, text = 'Anna') => ({ id, rect: box(left, top, width, height), text });
  const covers = (a, b) => (
    a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height
  );
  const inside = (label) => label.left >= 0 && label.top >= 0
    && label.left + label.width <= size.width && label.top + label.height <= size.height;

  it('puts a label under its face', () => {
    const label = placeLabels([face('a', 100, 100)], size).get('a');
    expect(label.top).toBeGreaterThanOrEqual(150);
    expect(label.height).toBe(LABEL_HEIGHT);
  });

  it('keeps labels inside the photo at every edge', () => {
    const faces = [face('a', 0, 0), face('b', 360, 0), face('c', 0, 250), face('d', 360, 250)];
    for (const label of placeLabels(faces, size).values()) expect(inside(label)).toBe(true);
  });

  it('goes above the face when another face is under it', () => {
    const label = placeLabels([face('a', 100, 100), face('b', 100, 152, 40, 50, null)], size).get('a');
    expect(label.top + label.height).toBeLessThanOrEqual(100);
  });

  it('keeps labels off other faces and off each other in a row of faces', () => {
    const faces = [face('a', 100, 100), face('b', 145, 100), face('c', 190, 100)];
    const labels = [...placeLabels(faces, size).entries()];
    for (const [id, label] of labels) {
      for (const other of faces) if (other.id !== id) expect(covers(label, other.rect)).toBe(false);
      for (const [otherId, otherLabel] of labels) if (otherId !== id) expect(covers(label, otherLabel)).toBe(false);
    }
  });

  it('makes no label for a face without a text', () => {
    expect(placeLabels([face('a', 100, 100, 40, 50, null)], size).size).toBe(0);
  });
});
