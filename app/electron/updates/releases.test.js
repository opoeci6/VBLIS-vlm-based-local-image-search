// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { RELEASES_PAGE, RELEASES_URL, REPO } from './config.js';
import { MAX_NOTES_CHARS, cleanNotes, findUpdate } from './releases.js';
import { API_URL, downloadUrl, makeFetch, releaseEntry } from './test-helpers.js';

const fetchOf = (list) => makeFetch(new Map([[API_URL, typeof list === 'string' ? list : JSON.stringify(list)]]));
const find = (list, currentVersion = '0.10.0', extra = {}) => findUpdate({ fetch: fetchOf(list), currentVersion, ...extra });
const full = (tag, extra = {}) => releaseEntry({ tag, files: { [`VBLIS-Setup-${tag.replace(/^v/, '')}.exe`]: 100, 'SHA256SUMS.txt': 50 }, ...extra });

describe('findUpdate: which release', () => {
  it('uses the real API address by default', () => {
    expect(RELEASES_URL).toBe(`https://api.github.com/repos/${REPO}/releases?per_page=30`);
    expect(API_URL).toBe(RELEASES_URL);
  });

  it('asks the API in the documented way', async () => {
    const fetchFn = fetchOf([]);
    await findUpdate({ fetch: fetchFn, currentVersion: '0.10.0' });
    expect(fetchFn.calls).toEqual([API_URL]);
    expect(fetchFn.inits[0].headers).toEqual({ Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' });
    expect(fetchFn.inits[0].signal).toBeInstanceOf(AbortSignal);
  });

  it('returns null when up to date, or ahead', async () => {
    expect(await find([full('v0.10.0')])).toBeNull();
    expect(await find([full('v0.9.2')])).toBeNull();
    expect(await find([])).toBeNull();
  });

  it('returns the version, tag, date, page and checked assets of a newer release', async () => {
    const found = await find([full('v0.10.1')]);
    expect(found).toMatchObject({
      version: '0.10.1',
      tag: 'v0.10.1',
      publishedAt: '2026-12-15T10:00:00Z',
      htmlUrl: `https://github.com/${REPO}/releases/tag/v0.10.1`,
    });
    expect(found.assets).toBeInstanceOf(Map);
    expect(found.assets.get('VBLIS-Setup-0.10.1.exe')).toEqual({ size: 100, url: downloadUrl('v0.10.1', 'VBLIS-Setup-0.10.1.exe') });
    expect(found.assets.get('SHA256SUMS.txt').size).toBe(50);
  });

  it('takes the greatest version, whatever the order of the list', async () => {
    const list = [full('v0.10.2'), full('v0.10.10'), full('v0.10.9'), full('v0.11.0'), full('v0.10.1')];
    expect((await find(list)).version).toBe('0.11.0');
    expect((await find([...list].reverse())).version).toBe('0.11.0');
    expect((await find([full('v0.10.9'), full('v0.10.10')])).version).toBe('0.10.10');
  });

  it('skips drafts', async () => {
    const found = await find([full('v0.11.0', { draft: true }), full('v0.10.1')]);
    expect(found.version).toBe('0.10.1');
  });

  it('skips the runtime-packs release and other tags that are not versions', async () => {
    const list = [full('runtime-packs'), full('nightly'), full('v1.2'), full('v0.10.1+build.5'), full('v0.10.1')];
    expect((await find(list)).version).toBe('0.10.1');
    expect(await find([full('runtime-packs')])).toBeNull();
  });

  it('shows pre-releases only to a pre-release build', async () => {
    const list = [full('v0.10.1-rc.2', { prerelease: true }), full('v0.10.0')];
    expect(await find(list, '0.10.0')).toBeNull();
    expect((await find(list, '0.10.1-rc.1')).version).toBe('0.10.1-rc.2');
  });

  it('treats the prerelease flag and a prerelease version alike', async () => {
    // flag only
    expect(await find([full('v0.10.1', { prerelease: true })], '0.10.0')).toBeNull();
    expect((await find([full('v0.10.1', { prerelease: true })], '0.10.1-rc.1')).version).toBe('0.10.1');
    // version only
    expect(await find([full('v0.10.1-rc.1', { prerelease: false })], '0.10.0')).toBeNull();
  });

  it('offers the final release to a pre-release build, and orders rc.1 < rc.2 < final', async () => {
    const list = [full('v0.10.1-rc.1', { prerelease: true }), full('v0.10.1-rc.2', { prerelease: true })];
    expect((await find(list, '0.10.0-rc.9')).version).toBe('0.10.1-rc.2');
    expect(await find(list, '0.10.1-rc.2')).toBeNull();
    expect((await find([...list, full('v0.10.1')], '0.10.1-rc.2')).version).toBe('0.10.1');
  });

  it('does not downgrade a pre-release build to an older final release', async () => {
    expect(await find([full('v0.10.0')], '0.10.1-rc.1')).toBeNull();
  });

  it('ignores junk entries in the list', async () => {
    const list = [null, 5, 'x', [], {}, { tag_name: 7 }, { tag_name: 'v9.9.9', draft: true }, full('v0.10.1')];
    expect((await find(list)).version).toBe('0.10.1');
  });

  it('returns null when the running version is not a version', async () => {
    expect(await find([full('v0.10.1')], 'dev')).toBeNull();
  });
});

describe('findUpdate: notes', () => {
  it('returns the cleaned body of the release as notes', async () => {
    const found = await find([full('v0.10.1', { body: '  ## What is new\r\n- one\r\n- two\r\n' })]);
    expect(found.notes).toBe('## What is new\n- one\n- two');
  });

  it('returns null notes when the release has no body, or one that is not a string', async () => {
    expect((await find([full('v0.10.1')])).notes).toBeNull();
    expect((await find([full('v0.10.1', { body: null })])).notes).toBeNull();
    expect((await find([full('v0.10.1', { body: 5 })])).notes).toBeNull();
    expect((await find([full('v0.10.1', { body: { text: 'x' } })])).notes).toBeNull();
  });

  it('takes the notes of the release that is offered, not of an older one', async () => {
    const list = [full('v0.10.1', { body: 'old' }), full('v0.10.2', { body: 'new' })];
    expect((await find(list)).notes).toBe('new');
  });
});

describe('cleanNotes', () => {
  it('is null for anything that is not text with something in it', () => {
    for (const value of [undefined, null, 5, true, {}, [], '', '   ', '\n\t \r\n', '\u0000\u200e\u202e']) {
      expect(cleanNotes(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('turns CRLF and a lone CR into LF', () => {
    expect(cleanNotes('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
    expect(cleanNotes('a\r\n\r\nb')).toBe('a\n\nb');
  });

  it('keeps tabs and line feeds, and removes the other control characters', () => {
    expect(cleanNotes('a\tb\nc\u0000d\u0007e\u001Bf\u000Bg\u000Ch\u007Fi\u0085j\u009Fk')).toBe('a\tb\ncdefghijk');
  });

  it('removes the characters that change the direction of the text', () => {
    const bidi = '\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069';
    expect(cleanNotes(`gnp${bidi}.exe`)).toBe('gnp.exe');
    expect(cleanNotes('a\u202eb')).toBe('ab');
  });

  it('keeps ordinary text, including letters, emoji and Chinese', () => {
    const text = 'Neu: Suche ändern, 中文, 😀 and `code` <b>x</b> [a](https://example.com)';
    expect(cleanNotes(text)).toBe(text);
  });

  it('trims the ends', () => {
    expect(cleanNotes('\n\n  text  \n\n')).toBe('text');
  });

  it('leaves a text of exactly the limit alone', () => {
    const text = 'x'.repeat(MAX_NOTES_CHARS);
    expect(cleanNotes(text)).toBe(text);
  });

  it('measures the limit after cleaning', () => {
    const text = `${'x'.repeat(MAX_NOTES_CHARS)}\u0000\u0000\r\n`;
    expect(cleanNotes(text)).toBe('x'.repeat(MAX_NOTES_CHARS));
  });

  it('cuts a longer text at the last line end before the limit and says so', () => {
    const lines = Array.from({ length: 5000 }, (_, index) => `line ${index}`).join('\n');
    const cut = cleanNotes(lines);
    expect(cut.length).toBeLessThanOrEqual(MAX_NOTES_CHARS);
    expect(cut.endsWith('\n\n…')).toBe(true);
    const kept = cut.slice(0, -3);
    expect(lines.startsWith(kept)).toBe(true);
    expect(lines.charAt(kept.length)).toBe('\n'); // whole lines only
    expect(kept.length).toBeGreaterThan(MAX_NOTES_CHARS - 40);
  });

  it('cuts at the limit when there is no line end, and the single dots character is U+2026', () => {
    const cut = cleanNotes('y'.repeat(MAX_NOTES_CHARS + 500));
    expect(cut.length).toBe(MAX_NOTES_CHARS);
    expect(cut.endsWith('y\n\n…')).toBe(true);
    expect(cut.endsWith('...')).toBe(false);
  });

  it('never cuts a character outside the basic plane in the middle', () => {
    const face = '😀'; // two UTF-16 units
    const limit = MAX_NOTES_CHARS - 3;
    // the pair would straddle the limit: its first half is the last unit that fits
    const text = `${'a'.repeat(limit - 1)}${face}${'b'.repeat(100)}`;
    const cut = cleanNotes(text);
    expect(cut).toBe(`${'a'.repeat(limit - 1)}\n\n…`);
    // and a pair that fits whole is kept
    const fits = cleanNotes(`${'a'.repeat(limit - 2)}${face}${'b'.repeat(100)}`);
    expect(fits).toBe(`${'a'.repeat(limit - 2)}${face}\n\n…`);
    for (const result of [cut, fits]) expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(result)).toBe(false);
  });

  it('does not leave blank space before the cut mark', () => {
    const text = `${'a'.repeat(MAX_NOTES_CHARS - 20)}\n\n\n${'b'.repeat(100)}`;
    expect(cleanNotes(text)).toBe(`${'a'.repeat(MAX_NOTES_CHARS - 20)}\n\n…`);
  });
});

describe('findUpdate: addresses', () => {
  it('keeps the page of the release when it is on the repository', async () => {
    const found = await find([full('v0.10.1')]);
    expect(found.htmlUrl.startsWith(`https://github.com/${REPO}/releases/`)).toBe(true);
  });

  it.each([
    'https://evil.example/releases/tag/v0.10.1',
    `https://github.com/other/repo/releases/tag/v0.10.1`,
    `https://github.com/${REPO}-x/releases/tag/v0.10.1`,
    `http://github.com/${REPO}/releases/tag/v0.10.1`,
    'javascript:alert(1)',
    '',
  ])('falls back to the releases page for the page %j', async (htmlUrl) => {
    const found = await find([full('v0.10.1', { htmlUrl })]);
    expect(found.htmlUrl).toBe(RELEASES_PAGE);
  });

  it('falls back to the releases page when there is no page', async () => {
    const entry = full('v0.10.1');
    delete entry.html_url;
    expect((await find([entry])).htmlUrl).toBe(RELEASES_PAGE);
  });

  it('drops assets whose address is not the release download address', async () => {
    const entry = full('v0.10.1');
    entry.assets.push({ name: 'evil.exe', size: 1, browser_download_url: 'https://evil.example/evil.exe' });
    entry.assets.push({ name: 'other-tag.exe', size: 1, browser_download_url: downloadUrl('v0.9.0', 'other-tag.exe') });
    entry.assets.push({ name: 'wrong-name.exe', size: 1, browser_download_url: downloadUrl('v0.10.1', 'another.exe') });
    entry.assets.push({ name: 'http.exe', size: 1, browser_download_url: downloadUrl('v0.10.1', 'http.exe').replace('https:', 'http:') });
    entry.assets.push({ name: 'other-repo.exe', size: 1, browser_download_url: `https://github.com/someone/else/releases/download/v0.10.1/other-repo.exe` });
    entry.assets.push({ name: 'query.exe', size: 1, browser_download_url: `${downloadUrl('v0.10.1', 'query.exe')}?x=1` });
    entry.assets.push({ name: 'no-url.exe', size: 1 });
    const found = await find([entry]);
    expect([...found.assets.keys()].sort()).toEqual(['SHA256SUMS.txt', 'VBLIS-Setup-0.10.1.exe']);
  });

  it('accepts the encoded form of a name', async () => {
    const entry = full('v0.10.1');
    entry.assets.push({ name: 'a b.txt', size: 3, browser_download_url: `https://github.com/${REPO}/releases/download/v0.10.1/a%20b.txt` });
    expect((await find([entry])).assets.has('a b.txt')).toBe(true);
  });

  it('drops assets with a bad size, and a second asset with the same name', async () => {
    const entry = full('v0.10.1');
    const url = downloadUrl('v0.10.1', 'x.bin');
    entry.assets.push({ name: 'x.bin', size: 5, browser_download_url: url }, { name: 'x.bin', size: 9, browser_download_url: url });
    entry.assets.push({ name: 'neg.bin', size: -1, browser_download_url: downloadUrl('v0.10.1', 'neg.bin') });
    entry.assets.push({ name: 'str.bin', size: '5', browser_download_url: downloadUrl('v0.10.1', 'str.bin') });
    const found = await find([entry]);
    expect(found.assets.get('x.bin').size).toBe(5);
    expect(found.assets.has('neg.bin')).toBe(false);
    expect(found.assets.has('str.bin')).toBe(false);
  });

  describe('with an override address (local tests)', () => {
    const override = 'http://127.0.0.1:8123/releases';
    const entryAt = (base) => ({
      ...full('v0.10.1'),
      html_url: `${base}/page`,
      assets: [
        { name: 'VBLIS-Setup-0.10.1.exe', size: 100, browser_download_url: `${base}/files/VBLIS-Setup-0.10.1.exe` },
        { name: 'elsewhere.exe', size: 1, browser_download_url: 'http://127.0.0.1:9999/elsewhere.exe' },
        { name: 'github.exe', size: 1, browser_download_url: downloadUrl('v0.10.1', 'github.exe') },
      ],
    });

    it('wants asset addresses on the same origin, and no longer the GitHub ones', async () => {
      const fetchFn = makeFetch(new Map([[override, JSON.stringify([entryAt('http://127.0.0.1:8123')])]]));
      const found = await findUpdate({ fetch: fetchFn, currentVersion: '0.10.0', url: override });
      expect(fetchFn.calls).toEqual([override]);
      expect([...found.assets.keys()]).toEqual(['VBLIS-Setup-0.10.1.exe']);
      expect(found.htmlUrl).toBe('http://127.0.0.1:8123/page');
    });
  });
});

describe('findUpdate: failures', () => {
  it('is offline when the request fails', async () => {
    const fetchFn = makeFetch(new Map([[API_URL, { throws: new TypeError('fetch failed') }]]));
    await expect(findUpdate({ fetch: fetchFn, currentVersion: '0.10.0' })).rejects.toMatchObject({ name: 'UpdateError', code: 'offline' });
  });

  it('is offline when the body breaks off or never arrives', async () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.error(new Error('connection reset'));
      },
    });
    const fetchFn = makeFetch(new Map([[API_URL, { body: stream }]]));
    await expect(findUpdate({ fetch: fetchFn, currentVersion: '0.10.0' })).rejects.toMatchObject({ code: 'offline' });
  });

  it.each([403, 404, 429, 500, 503, 204, 301])('is unavailable for HTTP %i', async (status) => {
    const fetchFn = makeFetch(new Map([[API_URL, { status, body: status === 204 ? null : '[]' }]]));
    await expect(findUpdate({ fetch: fetchFn, currentVersion: '0.10.0' })).rejects.toMatchObject({ code: 'unavailable' });
  });

  it.each(['not json', '{"message":"rate limit"}', 'null', '"x"', '5', ''])('is unavailable for the body %j', async (body) => {
    await expect(find(body)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('is unavailable for a list that is far too large', async () => {
    const big = `[${'0,'.repeat(5 * 1024 * 1024)}0]`;
    await expect(find(big)).rejects.toMatchObject({ code: 'unavailable' });
  });
});
