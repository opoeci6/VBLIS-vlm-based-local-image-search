// Where the frames of the faces and their names go on a photo. Pure helpers, in CSS pixels unless said otherwise.
// A face box is [x, y, w, h] in parts of the upright photo (GET /people/in-photo); it may stick out of the photo.

export const LABEL_HEIGHT = 22;
const LABEL_MAX_WIDTH = 160;
const LABEL_PADDING = 14;
const LABEL_GAP = 3;
// About the width of one character of the label's font; a CJK character takes a whole square
const NARROW_WIDTH = 7.5;
const WIDE_WIDTH = 13;

/**
 * The part of an <img> with object-contain that the picture is drawn in. `box`: where the element is
 * ({ left, top, width, height }); `natural`: the size of the picture file ({ width, height }). Null while either has
 * no size.
 */
export function drawnRect(box, natural) {
  if (!(box.width > 0 && box.height > 0 && natural.width > 0 && natural.height > 0)) return null;
  const scale = Math.min(box.width / natural.width, box.height / natural.height);
  const width = natural.width * scale;
  const height = natural.height * scale;
  return { left: box.left + (box.width - width) / 2, top: box.top + (box.height - height) / 2, width, height };
}

const clamp = (value, low, high) => Math.min(Math.max(value, low), high);

// A face box cut to the photo, still in parts of it.
export function clampBox([x, y, w, h]) {
  const left = clamp(x, 0, 1);
  const top = clamp(y, 0, 1);
  return { x: left, y: top, w: clamp(x + w, 0, 1) - left, h: clamp(y + h, 0, 1) - top };
}

export function labelWidth(text) {
  let width = LABEL_PADDING;
  for (const character of String(text)) width += character.codePointAt(0) > 0x2e7f ? WIDE_WIDTH : NARROW_WIDTH;
  return Math.ceil(Math.min(width, LABEL_MAX_WIDTH));
}

const overlap = (a, b) => (
  Math.max(0, Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left))
  * Math.max(0, Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top))
);

// Where a label could go, the best first: under the face, over it, beside it, then inside its lower edge.
const candidates = (face, width, height) => {
  const center = face.left + (face.width - width) / 2;
  const middle = face.top + (face.height - height) / 2;
  return [
    { left: center, top: face.top + face.height + LABEL_GAP },
    { left: center, top: face.top - height - LABEL_GAP },
    { left: face.left + face.width + LABEL_GAP, top: middle },
    { left: face.left - width - LABEL_GAP, top: middle },
    { left: center, top: face.top + face.height - height - LABEL_GAP },
  ];
};

/**
 * The place of every label: inside the photo (`size`: { width, height }) and off the other faces' frames and labels
 * when there is such a place, else where it covers the least. `faces`: [{ id, rect, text }], `text` null for a face
 * without a label. Returns a Map id -> { left, top, width, height }.
 */
export function placeLabels(faces, size) {
  const placed = new Map();
  for (const face of faces) {
    if (!face.text) continue;
    const width = Math.min(labelWidth(face.text), size.width);
    const height = Math.min(LABEL_HEIGHT, size.height);
    const others = [...faces.filter((other) => other.id !== face.id).map((other) => other.rect), ...placed.values()];
    let best = null;
    let least = Infinity;
    for (const spot of candidates(face.rect, width, height)) {
      // Kept inside the photo; being pushed there is only worse when it then covers something
      const label = {
        left: clamp(spot.left, 0, size.width - width), top: clamp(spot.top, 0, size.height - height), width, height,
      };
      const moved = Math.abs(label.left - spot.left) + Math.abs(label.top - spot.top);
      const covered = others.reduce((sum, other) => sum + overlap(label, other), 0) + overlap(label, face.rect) / 4;
      const cost = covered * 1000 + moved;
      if (cost < least) {
        best = label;
        least = cost;
      }
    }
    placed.set(face.id, best);
  }
  return placed;
}
