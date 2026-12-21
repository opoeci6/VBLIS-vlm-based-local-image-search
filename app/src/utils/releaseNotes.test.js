import { describe, expect, it } from 'vitest';
import { parseReleaseNotes } from './releaseNotes';

const text = (value) => ({ type: 'text', text: value });

// The plain text of inline nodes, markers gone.
const flat = (nodes) => nodes.map((node) => (node.children ? flat(node.children) : node.text)).join('');

// Shapes copied from real release notes (v0.8.0, v0.9.0, v0.10.1); docs/ is not in the repository, so they live here.
const SAMPLE = [
  'VBLIS v0.10.1 can tell you when a new version is out. It also makes "May show more characters" easier to use.',
  '',
  '## Highlights',
  '',
  '- **Updates.** **Settings** → **About and updates** shows your version.',
  '  - **Installed version:** a new version downloads in the background, then **Restart to update**.',
  '  - **Portable version and servers:** VBLIS tells you that a new version is out.',
  '- **"Not this one" for suggestions.** Each **Maybe also** suggestion now has an ×.',
  '',
  '## Updating from v0.10.0',
  '',
  '- v0.10.0 cannot update itself: download v0.10.1 by hand this once.',
  '',
  '## Downloads',
  '',
  '- `VBLIS-Setup-0.9.0.exe`: the installer (recommended).',
  '- `VBLIS-0.9.0-win.7z`: the portable version. Extract it with [7-Zip](https://www.7-zip.org/) into a folder you can write to.',
  '',
  'Place names: [GeoNames](https://www.geonames.org/), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).',
  '',
  '  - **PyTorch CUDA**, about 1.9 GB: the fastest;',
  '  - **DirectML**, about 0.15 GB: for AMD and Intel graphics;',
  '  Updates keep the engine, so this happens once.'
].join('\n');

describe('parseReleaseNotes: input', () => {
  it.each([[''], ['   \n\n  '], [null], [undefined], [42]])('gives no blocks for %j', (value) => {
    expect(parseReleaseNotes(value)).toEqual([]);
  });

  it('reads Windows and old Mac line ends like Unix ones', () => {
    expect(parseReleaseNotes('# A\r\n\r\ntext\r\nmore\r- x')).toEqual(parseReleaseNotes('# A\n\ntext\nmore\n- x'));
  });
});

describe('parseReleaseNotes: blocks', () => {
  it('reads headings of every level, with a closing run of #', () => {
    const blocks = parseReleaseNotes('# One\n## Two ##\n###### Six\n####### seven\n#tag');
    expect(blocks.slice(0, 3).map((block) => [block.type, block.level, flat(block.inline)])).toEqual([
      ['heading', 1, 'One'], ['heading', 2, 'Two'], ['heading', 6, 'Six']
    ]);
    // Seven # and a # without a space are text
    expect(blocks[3]).toEqual({ type: 'paragraph', inline: [text('####### seven #tag')] });
  });

  it('keeps a # of the title that is not a closing run', () => {
    expect(flat(parseReleaseNotes('## Windows C#')[0].inline)).toBe('Windows C#');
  });

  it('joins the lines of a paragraph with a space and splits paragraphs at blank lines', () => {
    const blocks = parseReleaseNotes('first line\nsecond line\n\n\nnext paragraph');
    expect(blocks).toEqual([
      { type: 'paragraph', inline: [text('first line second line')] },
      { type: 'paragraph', inline: [text('next paragraph')] }
    ]);
  });

  it.each(['---', '***', '___', '- - -', '  * * *  ', '-----'])('reads %j as a rule', (line) => {
    expect(parseReleaseNotes(`above\n\n${line}\n\nbelow`).map((block) => block.type)).toEqual(['paragraph', 'rule', 'paragraph']);
  });

  it('reads bullet lists with all three markers', () => {
    const [list] = parseReleaseNotes('- a\n* b\n+ c');
    expect(list.type).toBe('list');
    expect(list.ordered).toBe(false);
    expect(list.items.map((item) => flat(item.inline))).toEqual(['a', 'b', 'c']);
  });

  it('reads numbered lists, with the number they start at', () => {
    const [list] = parseReleaseNotes('3. three\n4) four');
    expect(list.ordered).toBe(true);
    expect(list.start).toBe(3);
    expect(list.items.map((item) => flat(item.inline))).toEqual(['three', 'four']);
  });

  it('does not take a number in a sentence for a list', () => {
    expect(parseReleaseNotes('1.5 million files').map((block) => block.type)).toEqual(['paragraph']);
    expect(parseReleaseNotes('Used since\n2020. Then more').map((block) => block.type)).toEqual(['paragraph']);
    expect(parseReleaseNotes('-not a list').map((block) => block.type)).toEqual(['paragraph']);
  });

  it('lets a bullet, but not a number above 1, interrupt a paragraph', () => {
    expect(parseReleaseNotes('Intro:\n- one\n- two').map((block) => block.type)).toEqual(['paragraph', 'list']);
    expect(parseReleaseNotes('Intro:\n1. one\n2. two').map((block) => block.type)).toEqual(['paragraph', 'list']);
  });

  it.each([
    ['two spaces', '- a\n  - b\n  - c\n- d'],
    ['three spaces', '- a\n   - b\n   - c\n- d'],
    ['four spaces', '- a\n    - b\n    - c\n- d'],
    ['a tab', '- a\n\t- b\n\t- c\n- d'],
  ])('nests a list by indentation of %s', (_name, source) => {
    const [list, ...rest] = parseReleaseNotes(source);
    expect(rest).toEqual([]);
    expect(list.items.map((item) => flat(item.inline))).toEqual(['a', 'd']);
    const [nested] = list.items[0].children;
    expect(nested.items.map((item) => flat(item.inline))).toEqual(['b', 'c']);
    expect(list.items[1].children).toEqual([]);
  });

  it('nests a numbered list inside a bullet and goes back out', () => {
    const [list] = parseReleaseNotes('- a\n  1. one\n  2. two\n    - deep\n- b');
    const nested = list.items[0].children[0];
    expect(nested.ordered).toBe(true);
    expect(nested.items[1].children[0].items.map((item) => flat(item.inline))).toEqual(['deep']);
    expect(list.items.map((item) => flat(item.inline))).toEqual(['a', 'b']);
  });

  it('starts a new list when the kind of marker changes at the same level', () => {
    const blocks = parseReleaseNotes('- a\n- b\n1. one\n2. two');
    expect(blocks.map((block) => [block.type, block.ordered])).toEqual([['list', false], ['list', true]]);
  });

  it('keeps a list going over blank lines between its items', () => {
    const blocks = parseReleaseNotes('- a\n\n- b\n\n- c');
    expect(blocks).toHaveLength(1);
    expect(blocks[0].items).toHaveLength(3);
  });

  it('joins lazy continuation lines to their item, also when they are not indented', () => {
    const [list, ...rest] = parseReleaseNotes('- first line\ncontinues here\n  and here\n- second');
    expect(rest).toEqual([]);
    expect(flat(list.items[0].inline)).toBe('first line continues here and here');
    expect(list.items).toHaveLength(2);
  });

  it('ends a list at a blank line followed by text that is not indented', () => {
    const blocks = parseReleaseNotes('- a\n\nAfter the list');
    expect(blocks.map((block) => block.type)).toEqual(['list', 'paragraph']);
  });

  it('keeps indented text after a blank line in the item above it', () => {
    const [list, ...rest] = parseReleaseNotes('- a\n\n  more about a\n- b');
    expect(rest).toEqual([]);
    expect(flat(list.items[0].inline)).toBe('a more about a');
  });

  it('ends a list at a heading or a rule', () => {
    expect(parseReleaseNotes('- a\n## H\n- b').map((block) => block.type)).toEqual(['list', 'heading', 'list']);
    expect(parseReleaseNotes('- a\n---\n- b').map((block) => block.type)).toEqual(['list', 'rule', 'list']);
  });

  it('flattens lists nested deeper than 6 levels', () => {
    const lines = [];
    for (let level = 0; level < 10; level += 1) lines.push(`${'  '.repeat(level)}- level ${level}`);
    const depthOf = (list) => 1 + Math.max(0, ...list.items.flatMap((item) => item.children.map(depthOf)));
    const blocks = parseReleaseNotes(lines.join('\n'));
    expect(blocks).toHaveLength(1);
    expect(depthOf(blocks[0])).toBe(6);
    const all = [];
    const collect = (list) => list.items.forEach((item) => { all.push(flat(item.inline)); item.children.forEach(collect); });
    collect(blocks[0]);
    expect(all).toHaveLength(10);
  });

  it('reads fenced code as it is, with the info word, and keeps markers and HTML inside it', () => {
    const blocks = parseReleaseNotes('Before\n```powershell\nGet-FileHash <file> # **not bold** [x](y)\n\n  indented\n```\nAfter');
    expect(blocks.map((block) => block.type)).toEqual(['paragraph', 'code', 'paragraph']);
    expect(blocks[1]).toEqual({ type: 'code', text: 'Get-FileHash <file> # **not bold** [x](y)\n\n  indented', info: 'powershell' });
  });

  it('closes a fence only with the same character and enough of it', () => {
    const [code, after] = parseReleaseNotes('~~~~\n~~~\n```\n~~~~\nout');
    expect(code.text).toBe('~~~\n```');
    expect(after.type).toBe('paragraph');
  });

  it('lets an unclosed fence run to the end, like GitHub', () => {
    const blocks = parseReleaseNotes('```\nline 1\nline 2');
    expect(blocks).toEqual([{ type: 'code', text: 'line 1\nline 2', info: '' }]);
  });

  it('ends a list at a fence', () => {
    expect(parseReleaseNotes('- a\n```\ncode\n```\n- b').map((block) => block.type)).toEqual(['list', 'code', 'list']);
  });

  it('reads a real release note', () => {
    const blocks = parseReleaseNotes(SAMPLE);
    expect(blocks.map((block) => block.type)).toEqual([
      'paragraph', 'heading', 'list', 'heading', 'list', 'heading', 'list', 'paragraph', 'list'
    ]);
    const highlights = blocks[2];
    expect(flat(highlights.items[0].inline)).toBe('Updates. Settings → About and updates shows your version.');
    expect(highlights.items[0].children[0].items.map((item) => flat(item.inline))).toEqual([
      'Installed version: a new version downloads in the background, then Restart to update.',
      'Portable version and servers: VBLIS tells you that a new version is out.'
    ]);
    expect(flat(highlights.items[1].inline)).toBe('"Not this one" for suggestions. Each Maybe also suggestion now has an ×.');
    expect(blocks[6].items.map((item) => flat(item.inline))).toEqual([
      'VBLIS-Setup-0.9.0.exe: the installer (recommended).',
      'VBLIS-0.9.0-win.7z: the portable version. Extract it with 7-Zip into a folder you can write to.'
    ]);
    expect(flat(blocks[7].inline)).toBe('Place names: GeoNames, licensed under CC BY 4.0.');
    // The last list: a continuation line (not a list item) belongs to the last item
    expect(flat(blocks[8].items[1].inline)).toBe('DirectML, about 0.15 GB: for AMD and Intel graphics; Updates keep the engine, so this happens once.');
  });
});

describe('parseReleaseNotes: inline', () => {
  const inline = (source) => parseReleaseNotes(source)[0].inline;

  it('reads bold, italic and code', () => {
    expect(inline('a **bold** and __also__ and *it* and _too_ and `code`')).toEqual([
      text('a '),
      { type: 'strong', children: [text('bold')] },
      text(' and '),
      { type: 'strong', children: [text('also')] },
      text(' and '),
      { type: 'em', children: [text('it')] },
      text(' and '),
      { type: 'em', children: [text('too')] },
      text(' and '),
      { type: 'code', text: 'code' }
    ]);
  });

  it('nests emphasis, and reads three markers as both', () => {
    expect(inline('**bold with *it* inside**')).toEqual([
      { type: 'strong', children: [text('bold with '), { type: 'em', children: [text('it')] }, text(' inside')] }
    ]);
    expect(inline('***both***')).toEqual([{ type: 'em', children: [{ type: 'strong', children: [text('both')] }] }]);
  });

  it('leaves markers inside code alone', () => {
    expect(inline('`**not bold** [a](b) <i>`')).toEqual([{ type: 'code', text: '**not bold** [a](b) <i>' }]);
    expect(inline('`` a ` b ``')).toEqual([{ type: 'code', text: 'a ` b' }]);
  });

  it('leaves snake_case_names, stars in arithmetic and lone markers as they are', () => {
    expect(flat(inline('use snake_case_names and 2*3*4 and a * b * c and my_var_ and __init__.py'))).toBe(
      'use snake_case_names and 2*3*4 and a * b * c and my_var_ and init.py'
    );
    expect(inline('snake_case_names')).toEqual([text('snake_case_names')]);
    expect(inline('2*3*4')).toEqual([text('2*3*4')]);
  });

  it('shows unclosed markers as typed', () => {
    expect(inline('**bold and *it and `code and [link](x and [text and ![img')).toEqual([
      text('**bold and *it and `code and [link](x and [text and ![img')
    ]);
    expect(inline('a ** b')).toEqual([text('a ** b')]);
    expect(inline('a ****')).toEqual([text('a ****')]);
  });

  it('reduces links and pictures to their text', () => {
    expect(inline('see [the **docs**](https://example.com/a_(b)?x=1 "title") and ![a logo](https://example.com/x.png) now')).toEqual([
      text('see the '),
      { type: 'strong', children: [text('docs')] },
      text(' and a logo now')
    ]);
    expect(JSON.stringify(parseReleaseNotes('[x](https://evil.example) ![y](https://evil.example/i.png)'))).not.toContain('evil');
  });

  it('shows links without a target and with nested brackets as text', () => {
    expect(inline('[just text] and [ref][1] and [a [b] c](x)')).toEqual([text('[just text] and [ref][1] and a [b] c')]);
  });

  it('shows the address of <https://...> and every other tag as text', () => {
    expect(inline('go to <https://example.com/path> or <http://a.b/c?d=1>')).toEqual([text('go to https://example.com/path or http://a.b/c?d=1')]);
    expect(inline('<b>bold</b> <img src=x onerror=alert(1)> <script>alert(1)</script> a < b > c <br/>')).toEqual([
      text('<b>bold</b> <img src=x onerror=alert(1)> <script>alert(1)</script> a < b > c <br/>')
    ]);
    expect(inline('<javascript:alert(1)> <ftp://x.y/z>')).toEqual([text('<javascript:alert(1)> <ftp://x.y/z>')]);
  });

  it('reads backslash escapes', () => {
    expect(inline('\\*not italic\\* and \\[x\\](y) and \\`tick\\` and 100\\% and \\\\ and \\a')).toEqual([
      text('*not italic* and [x](y) and `tick` and 100% and \\ and \\a')
    ]);
  });

  it('drops HTML comments, on one line and over several, but not inside code', () => {
    expect(inline('before <!-- hidden --> after')).toEqual([text('before  after')]);
    const blocks = parseReleaseNotes('one\n<!-- a comment\nover lines\n  - not a list\n-->\ntwo\n\n<!-- alone -->\n\nthree');
    expect(blocks.map((block) => flat(block.inline))).toEqual(['one two', 'three']);
    expect(parseReleaseNotes('```\n<!-- kept -->\n```')[0].text).toBe('<!-- kept -->');
    expect(parseReleaseNotes('- a <!-- x --> b <!-- y --> c')[0].items[0].inline).toEqual([text('a  b  c')]);
  });

  it('shows a comment that never ends as text', () => {
    expect(flat(parseReleaseNotes('start <!-- never closed\nnext line')[0].inline)).toBe('start <!-- never closed next line');
  });

  it('stops nesting emphasis after a few levels and shows the markers of the rest as text', () => {
    const levels = 12;
    const open = (level) => `${level % 2 ? '_' : '**'}w${level} `;
    const close = (level) => ` w${level}${level % 2 ? '_' : '**'}`;
    let source = 'core';
    for (let level = levels - 1; level >= 0; level -= 1) source = `${open(level)}${source}${close(level)}`;
    const nodes = inline(source);
    const depthOf = (list) => 1 + Math.max(0, ...list.map((node) => (node.children ? depthOf(node.children) : 0)));
    expect(depthOf(nodes)).toBeLessThanOrEqual(8);
    const words = flat(nodes).match(/w\d+|core/g);
    expect(words).toEqual([...Array.from({ length: levels }, (_, level) => `w${level}`), 'core', ...Array.from({ length: levels }, (_, level) => `w${levels - 1 - level}`)]);
  });

  it('makes no elements out of anything: only text, code, strong and em come out', () => {
    const nodes = (list) => list.flatMap((node) => [node, ...(node.children ? nodes(node.children) : [])]);
    const all = nodes(inline('<script>x</script> **a** *b* `c` [d](e) ![f](g) <https://h.i> <!-- j -->'));
    expect(new Set(all.map((node) => node.type))).toEqual(new Set(['text', 'strong', 'em', 'code']));
  });
});

describe('parseReleaseNotes: hostile input stays fast', () => {
  const N = 20000;
  const timed = (source) => {
    const start = performance.now();
    parseReleaseNotes(source);
    return performance.now() - start;
  };

  it.each([
    ['stars', '*'.repeat(N)],
    ['stars with words', '*a '.repeat(N / 3)],
    ['stars with words before them', 'a* '.repeat(N / 3)],
    ['double stars with words', '**a '.repeat(N / 4)],
    ['underscores', '_'.repeat(N)],
    ['underscores with words', '_a '.repeat(N / 3)],
    ['open brackets', '['.repeat(N)],
    ['nested brackets', `${'['.repeat(N / 2)}${']'.repeat(N / 2)}(x)`],
    ['links without an end', '[a]('.repeat(N / 4)],
    ['pictures', '![a]('.repeat(N / 5)],
    ['backticks', '`'.repeat(N)],
    ['backticks of growing length', Array.from({ length: 200 }, (_, index) => '`'.repeat(index + 1)).join(' ')],
    ['single backticks and words', '`a '.repeat(N / 3)],
    ['open angle brackets', '<'.repeat(N)],
    ['open angle brackets and a late close', `${'<a '.repeat(N / 3)}>`],
    ['open comments', '<!-- '.repeat(N / 5)],
    ['open comments on lines', '<!--\n'.repeat(N / 5)],
    ['backslashes', '\\'.repeat(N)],
    ['bullets in one line', '- '.repeat(N / 2)],
    ['bullets with words in one line', '- a '.repeat(N / 4)],
    ['numbers in one line', '1. '.repeat(N / 3)],
    ['deep indentation', Array.from({ length: 140 }, (_, index) => `${' '.repeat(index * 2)}- item`).join('\n')],
    ['many list lines', '- a\n  - b\n    - c\n'.repeat(N / 20)],
    ['many tabs', `- a\n${'\t'.repeat(N)}- b`],
    ['many spaces in a heading', `# a${' '.repeat(N)}b`],
    ['many headings', '#\n'.repeat(N / 2)],
    ['many fences', '```\n'.repeat(N / 4)],
    ['many rules', '---\n'.repeat(N / 4)],
    ['many blank lines', '\n'.repeat(N)],
    ['one long line', 'word '.repeat(N / 5)],
  ])('%s (20000 characters) takes under a second', (_name, source) => {
    expect(timed(source)).toBeLessThan(1000);
  });
});
