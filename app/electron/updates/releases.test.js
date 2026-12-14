// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { RELEASES_PAGE, RELEASES_URL, REPO } from './config.js';
import { findUpdate } from './releases.js';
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
