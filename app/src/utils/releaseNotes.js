// A tiny, safe reader for the Markdown of a GitHub release. The notes come from the internet, so nothing here ever
// makes HTML: parseReleaseNotes() returns plain blocks, and the window draws them as elements with text children.
//
// What it understands:
//  - blocks: headings (# to ######), bullet lists (-, *, +) and numbered lists (1. or 1)) nested by indentation,
//    paragraphs, fenced code (``` or ~~~) and horizontal rules (---, ***, ___);
//  - inside text: **bold**, __bold__, *italic*, _italic_, `code`, backslash escapes, [text](url) and ![alt](url);
//    <https://...> shows the address. Links are reduced to their text and never clickable.
// HTML comments (<!-- ... -->) are dropped. Every other tag is shown as the text it is. A marker that is never
// closed stays as it was typed.
//
// Block shapes:
//  { type: 'heading', level, inline }   { type: 'paragraph', inline }   { type: 'rule' }
//  { type: 'code', text, info }         { type: 'list', ordered, start, items: [{ inline, children: [list, ...] }] }
// Inline nodes: { type: 'text', text }, { type: 'code', text }, { type: 'strong' | 'em', children }.
//
// Every scan moves forward and a failed search is remembered (see `failed` below), so a text of 20000 stars,
// brackets or backticks costs a few passes over it, not one pass per character.

const MAX_LIST_DEPTH = 6;
const MAX_INLINE_DEPTH = 5;
const MAX_LINK_SCAN = 2000;
const TAB_WIDTH = 4;
const NEST_STEP = 2;

const isSpace = (ch) => ch === undefined || ch === ' ' || ch === '\t' || ch === '\n';
const isDigit = (ch) => ch !== undefined && ch >= '0' && ch <= '9';
const isWordChar = (ch) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
const isAsciiPunctuation = (ch) => ch !== undefined && /[!-/:-@[-`{-~]/.test(ch);

const runLength = (text, from) => {
  const ch = text[from];
  let end = from;
  while (text[end] === ch) end += 1;
  return end - from;
};

const pushText = (nodes, text) => {
  if (!text) return;
  const last = nodes[nodes.length - 1];
  if (last && last.type === 'text') last.text += text;
  else nodes.push({ type: 'text', text });
};

// ---------------------------------------------------------------------------------------------
// Inline
// ---------------------------------------------------------------------------------------------

// The start of the run of backticks after `from` that is exactly `size` long, or -1.
const findCodeClose = (text, from, size) => {
  let at = from;
  for (;;) {
    at = text.indexOf('`', at);
    if (at === -1) return -1;
    const run = runLength(text, at);
    if (run === size) return at;
    at += run;
  }
};

// The start of the run of `char` after `from` that closes an emphasis opened with `size` of them, or -1.
// A closer has the same length as the opener, follows something that is not a space and, for _ and a single *,
// ends at a word border (so snake_case_names and 2*3*4 are left alone).
const findEmphasisClose = (text, from, char, size) => {
  const needsBorder = char === '_' || size === 1;
  let at = from;
  while (at < text.length) {
    const ch = text[at];
    if (ch === '\\') {
      at += 2;
    } else if (ch !== char) {
      at += 1;
    } else {
      const run = runLength(text, at);
      if (run === size && at > from && !isSpace(text[at - 1]) && !(needsBorder && isWordChar(text[at + run]))) return at;
      at += run;
    }
  }
  return -1;
};

// closeOf[i] is the index of the ] that matches the [ at i, or -1. One pass with a stack.
const matchBrackets = (text) => {
  const closeOf = new Int32Array(text.length).fill(-1);
  const open = [];
  for (let at = 0; at < text.length; at += 1) {
    const ch = text[at];
    if (ch === '\\') at += 1;
    else if (ch === '[') open.push(at);
    else if (ch === ']' && open.length > 0) closeOf[open.pop()] = at;
  }
  return closeOf;
};

// The ) that ends a link address starting at `from` (addresses may hold balanced parentheses), or -1.
const findLinkEnd = (text, from) => {
  const limit = Math.min(text.length, from + MAX_LINK_SCAN);
  let depth = 1;
  for (let at = from; at < limit; at += 1) {
    const ch = text[at];
    if (ch === '\\') at += 1;
    else if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return at;
    }
  }
  return -1;
};

const AUTOLINK = /^https?:\/\/[^\s<>]+$/i;

const parseInline = (text, depth) => {
  if (depth > MAX_INLINE_DEPTH) return text ? [{ type: 'text', text }] : [];
  const nodes = [];
  const failed = new Set(); // 'char+size' of markers for which no closer exists in the rest of the text
  let closeOf = null;
  let nextGreater = -2; // the first > after the position, found once and reused
  let buffer = '';
  let at = 0;

  const flush = () => {
    pushText(nodes, buffer);
    buffer = '';
  };

  while (at < text.length) {
    const ch = text[at];

    if (ch === '\\') {
      if (isAsciiPunctuation(text[at + 1])) {
        buffer += text[at + 1];
        at += 2;
      } else {
        buffer += ch;
        at += 1;
      }
    } else if (ch === '`') {
      const size = runLength(text, at);
      const key = `\`${size}`;
      const close = failed.has(key) ? -1 : findCodeClose(text, at + size, size);
      if (close === -1) {
        failed.add(key);
        buffer += '`'.repeat(size);
        at += size;
      } else {
        let code = text.slice(at + size, close);
        if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
        flush();
        nodes.push({ type: 'code', text: code });
        at = close + size;
      }
    } else if (ch === '*' || ch === '_') {
      const run = runLength(text, at);
      const key = `${ch}${run}`;
      const opens = run <= 3
        && !isSpace(text[at + run])
        && !((ch === '_' || run === 1) && isWordChar(text[at - 1]))
        && !failed.has(key);
      const close = opens ? findEmphasisClose(text, at + run, ch, run) : -1;
      if (close === -1) {
        if (opens) failed.add(key);
        buffer += ch.repeat(run);
        at += run;
      } else {
        const inner = parseInline(text.slice(at + run, close), depth + 1);
        flush();
        if (run === 1) nodes.push({ type: 'em', children: inner });
        else if (run === 2) nodes.push({ type: 'strong', children: inner });
        else nodes.push({ type: 'em', children: [{ type: 'strong', children: inner }] });
        at = close + run;
      }
    } else if (ch === '[' || (ch === '!' && text[at + 1] === '[')) {
      const open = ch === '!' ? at + 1 : at;
      closeOf ??= matchBrackets(text);
      const close = closeOf[open];
      const end = close > open && text[close + 1] === '(' ? findLinkEnd(text, close + 2) : -1;
      if (end === -1) {
        buffer += ch;
        at += 1;
      } else {
        // The link or the picture is dropped; what it says stays.
        const inner = parseInline(text.slice(open + 1, close), depth + 1);
        flush();
        for (const node of inner) {
          if (node.type === 'text') pushText(nodes, node.text);
          else nodes.push(node);
        }
        at = end + 1;
      }
    } else if (ch === '<') {
      if (nextGreater !== -1 && nextGreater <= at) nextGreater = text.indexOf('>', at + 1);
      const address = nextGreater > at && nextGreater - at <= MAX_LINK_SCAN ? text.slice(at + 1, nextGreater) : '';
      if (address && AUTOLINK.test(address)) {
        buffer += address;
        at = nextGreater + 1;
      } else {
        buffer += ch;
        at += 1;
      }
    } else {
      buffer += ch;
      at += 1;
    }
  }
  flush();
  return nodes;
};

// ---------------------------------------------------------------------------------------------
// Blocks
// ---------------------------------------------------------------------------------------------

// The width of the leading blanks (a tab counts 4) and what follows them.
const splitIndent = (line) => {
  let indent = 0;
  let at = 0;
  for (; at < line.length; at += 1) {
    if (line[at] === ' ') indent += 1;
    else if (line[at] === '\t') indent += TAB_WIDTH;
    else break;
  }
  return { indent, rest: line.slice(at) };
};

const isBlank = (line) => line.trim() === '';

// { char, size, info, indent } of a line that opens a fenced code block, else null.
const readFenceOpen = (line) => {
  const { indent, rest } = splitIndent(line);
  const char = rest[0];
  if (char !== '`' && char !== '~') return null;
  const size = runLength(rest, 0);
  if (size < 3) return null;
  const info = rest.slice(size).trim();
  if (char === '`' && info.includes('`')) return null;
  return { char, size, info, indent };
};

const closesFence = (line, fence) => {
  const rest = line.trim();
  if (rest[0] !== fence.char) return false;
  const size = runLength(rest, 0);
  return size >= fence.size && size === rest.length;
};

const stripIndent = (line, width) => {
  let at = 0;
  while (at < width && line[at] === ' ') at += 1;
  return line.slice(at);
};

const readHeading = (rest) => {
  const level = runLength(rest, 0);
  if (rest[0] !== '#' || level > 6 || !isSpace(rest[level])) return null;
  let content = rest.slice(level).trim();
  // A closing run of # ("## Title ##") is not part of the title.
  let end = content.length;
  while (end > 0 && content[end - 1] === '#') end -= 1;
  if (end < content.length && (end === 0 || isSpace(content[end - 1]))) content = content.slice(0, end).trim();
  return { level, raw: content };
};

const isRule = (rest) => {
  const char = rest[0];
  if (char !== '-' && char !== '*' && char !== '_') return false;
  let count = 0;
  for (const ch of rest) {
    if (ch === char) count += 1;
    else if (ch !== ' ' && ch !== '\t') return false;
  }
  return count >= 3;
};

// { indent, ordered, start, content } of a line that starts a list item, else null.
const readListItem = (line) => {
  const { indent, rest } = splitIndent(line);
  const first = rest[0];
  let markerEnd = 0;
  let ordered = false;
  let start = null;
  if (first === '-' || first === '*' || first === '+') {
    markerEnd = 1;
  } else if (isDigit(first)) {
    let digits = 0;
    while (isDigit(rest[digits])) digits += 1;
    if (digits > 9 || (rest[digits] !== '.' && rest[digits] !== ')')) return null;
    markerEnd = digits + 1;
    ordered = true;
    start = Number(rest.slice(0, digits));
  } else {
    return null;
  }
  if (rest[markerEnd] !== undefined && rest[markerEnd] !== ' ' && rest[markerEnd] !== '\t') return null;
  return { indent, ordered, start, content: rest.slice(markerEnd).trim() };
};

// Takes the HTML comments out of lines[from] on. A comment may run over several lines. Returns the text that is
// left of that line (and of the lines the comment swallowed) and the index of the next line to read.
// A comment that is never closed stays as text, and `state.unclosed` stops looking for the rest.
const stripComments = (lines, from, state) => {
  let kept = '';
  let index = from;
  let rest = lines[index];
  let found = false;
  for (;;) {
    const open = state.unclosed ? -1 : rest.indexOf('<!--');
    if (open === -1) return { text: kept + rest, next: index + 1, found };
    let closeLine = index;
    let closeAt = rest.indexOf('-->', open + 4);
    while (closeAt === -1 && closeLine + 1 < lines.length) {
      closeLine += 1;
      closeAt = lines[closeLine].indexOf('-->');
    }
    if (closeAt === -1) {
      state.unclosed = true;
      return { text: kept + rest, next: index + 1, found };
    }
    kept += rest.slice(0, open);
    found = true;
    // closeAt counts from the start of `rest` on the same line, from the start of the line on a later one.
    rest = (closeLine === index ? rest : lines[closeLine]).slice(closeAt + 3);
    index = closeLine;
  }
};

const makeList = (ordered, start) => ({ type: 'list', ordered, start, items: [] });

// Turns the raw text of the blocks into inline nodes.
const finishBlock = (block) => {
  if (block.type === 'heading') return { type: 'heading', level: block.level, inline: parseInline(block.raw, 0) };
  if (block.type === 'paragraph') return { type: 'paragraph', inline: parseInline(block.raw, 0) };
  if (block.type === 'list') {
    return {
      type: 'list',
      ordered: block.ordered,
      start: block.start,
      items: block.items.map((item) => ({ inline: parseInline(item.raw, 0), children: item.children.map(finishBlock) }))
    };
  }
  return block;
};

export function parseReleaseNotes(source) {
  if (typeof source !== 'string' || !source.trim()) return [];
  const lines = source.split(/\r\n|\r|\n/);
  const blocks = [];
  const commentState = { unclosed: false };
  let paragraph = null; // lines of the paragraph being read
  let stack = []; // the open lists, outermost first: { indent, list }
  let afterBlank = false;

  const flushParagraph = () => {
    if (paragraph) blocks.push({ type: 'paragraph', raw: paragraph.join(' ') });
    paragraph = null;
  };

  const addItem = ({ indent, ordered, start, content }) => {
    const openList = (container) => {
      const list = makeList(ordered, start);
      container.push(list);
      return list;
    };
    if (stack.length === 0) {
      stack.push({ indent, list: openList(blocks) });
    } else {
      while (stack.length > 1 && indent < stack[stack.length - 1].indent) stack.pop();
      const top = stack[stack.length - 1];
      const lastItem = top.list.items[top.list.items.length - 1];
      if (indent >= top.indent + NEST_STEP && stack.length < MAX_LIST_DEPTH) {
        stack.push({ indent, list: openList(lastItem.children) });
      } else if (top.list.ordered !== ordered) {
        // A different kind of marker starts a new list beside this one.
        const parent = stack.length > 1 ? stack[stack.length - 2].list : null;
        const container = parent ? parent.items[parent.items.length - 1].children : blocks;
        stack[stack.length - 1] = { indent: top.indent, list: openList(container) };
      }
    }
    stack[stack.length - 1].list.items.push({ raw: content, children: [] });
  };

  const continueItem = (text) => {
    const { items } = stack[stack.length - 1].list;
    const item = items[items.length - 1];
    item.raw = item.raw ? `${item.raw} ${text}` : text;
  };

  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index];

    const fence = readFenceOpen(line);
    if (fence) {
      flushParagraph();
      stack = [];
      afterBlank = false;
      const body = [];
      index += 1;
      while (index < lines.length && !closesFence(lines[index], fence)) {
        body.push(stripIndent(lines[index], fence.indent));
        index += 1;
      }
      blocks.push({ type: 'code', text: body.join('\n'), info: fence.info });
      continue;
    }

    if (line.includes('<!--') && !commentState.unclosed) {
      const stripped = stripComments(lines, index, commentState);
      if (stripped.found) {
        index = stripped.next - 1;
        // A line that held only a comment is not there at all: it neither ends a paragraph nor starts one.
        if (isBlank(stripped.text)) continue;
        line = stripped.text;
      }
    }

    if (isBlank(line)) {
      flushParagraph();
      afterBlank = true;
      continue;
    }

    const { indent, rest } = splitIndent(line);
    if (indent < TAB_WIDTH) {
      const heading = readHeading(rest);
      if (heading) {
        flushParagraph();
        stack = [];
        afterBlank = false;
        blocks.push({ type: 'heading', level: heading.level, raw: heading.raw });
        continue;
      }
      if (isRule(rest)) {
        flushParagraph();
        stack = [];
        afterBlank = false;
        blocks.push({ type: 'rule' });
        continue;
      }
    }

    const item = readListItem(line);
    // Inside a list any indentation nests; outside one, four blanks are not a list. In the middle of a paragraph only
    // a non-empty bullet or a list that starts at 1 may interrupt it.
    const startsItem = item
      && (stack.length > 0 || item.indent < TAB_WIDTH)
      && (!paragraph || (item.content !== '' && (!item.ordered || item.start === 1)));
    if (startsItem) {
      flushParagraph();
      addItem(item);
      afterBlank = false;
      continue;
    }

    if (stack.length > 0 && (!afterBlank || indent >= NEST_STEP)) {
      // Text under a list item, indented or not (a lazy continuation), belongs to that item.
      continueItem(rest.trim());
      afterBlank = false;
      continue;
    }

    stack = [];
    afterBlank = false;
    if (!paragraph) paragraph = [];
    paragraph.push(rest.trim());
  }
  flushParagraph();
  return blocks.map(finishBlock);
}
