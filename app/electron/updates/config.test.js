// @vitest-environment node
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RELEASES_PAGE, RELEASES_URL, REPO, installerName, normalizeReleasesUrl, resolveUpdateConfig } from './config.js';
import { UPDATE_PUBLIC_KEY_PEM } from './publicKey.js';

const quiet = { warn: vi.fn() };
const DATA = path.join('C:', 'Users', 'me', 'AppData', 'Local', 'VBLIS');

describe('names and addresses', () => {
  it('has the documented constants', () => {
    expect(REPO).toBe('opoeci6/VBLIS-vlm-based-local-image-search');
    expect(RELEASES_URL).toBe('https://api.github.com/repos/opoeci6/VBLIS-vlm-based-local-image-search/releases?per_page=30');
    expect(RELEASES_PAGE).toBe('https://github.com/opoeci6/VBLIS-vlm-based-local-image-search/releases');
    expect(installerName('0.10.1-rc.1')).toBe('VBLIS-Setup-0.10.1-rc.1.exe');
  });

  it('ships a real Ed25519 key (the tests never use it)', () => {
    expect(UPDATE_PUBLIC_KEY_PEM).toMatch(/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=]+\n-----END PUBLIC KEY-----\n$/);
  });
});

describe('normalizeReleasesUrl', () => {
  it.each(['https://example.com/releases', 'http://127.0.0.1:8123/releases', 'http://localhost:9/r?x=1', 'http://[::1]:5/r'])('accepts %s', (url) => {
    expect(() => normalizeReleasesUrl(url)).not.toThrow();
  });

  it.each(['', 'nonsense', 'http://example.com/r', 'ftp://127.0.0.1/r', 'file:///c:/x', 'https://user:pw@example.com/r', 'javascript:alert(1)', 5, null])('refuses %j', (url) => {
    expect(() => normalizeReleasesUrl(url)).toThrow();
  });
});

describe('resolveUpdateConfig', () => {
  const resolve = (input) => resolveUpdateConfig({ logger: quiet, readFile: () => { throw new Error('no file'); }, ...input });

  it('an installed build downloads into <data>\\updates', () => {
    const config = resolve({ isPackaged: true, isInstalled: true, dataDir: DATA });
    expect(config).toEqual({ kind: 'installer', downloadDir: path.join(DATA, 'updates'), releasesUrl: RELEASES_URL, publicKeyPem: UPDATE_PUBLIC_KEY_PEM });
  });

  it('the portable build only tells', () => {
    expect(resolve({ isPackaged: true, isInstalled: false, dataDir: DATA })).toMatchObject({ kind: 'portable', downloadDir: null });
  });

  it('an installed build without a data folder only tells', () => {
    expect(resolve({ isPackaged: true, isInstalled: true, dataDir: null })).toMatchObject({ kind: 'portable', downloadDir: null });
  });

  it('dev only tells', () => {
    expect(resolve({ isPackaged: false, dataDir: null, userDataDir: 'X' })).toMatchObject({ kind: 'dev', downloadDir: null });
  });

  describe('dry run', () => {
    const env = { VBLIS_UPDATE_DRY_RUN: '1' };

    it('downloads into <VBLIS_DATA_DIR>/updates when that is set', () => {
      expect(resolve({ isPackaged: false, env, dataDir: DATA, userDataDir: 'U' })).toMatchObject({ kind: 'dry-run', downloadDir: path.join(DATA, 'updates') });
    });

    it('falls back to <userData>/updates, never to api/', () => {
      const config = resolve({ isPackaged: false, env, dataDir: null, userDataDir: path.join('C:', 'Roaming', 'VBLIS-dev') });
      expect(config).toMatchObject({ kind: 'dry-run', downloadDir: path.join('C:', 'Roaming', 'VBLIS-dev', 'updates') });
      expect(config.downloadDir).not.toMatch(/[\\/]api[\\/]/);
    });

    it('is ignored by a packaged build', () => {
      expect(resolve({ isPackaged: true, isInstalled: true, dataDir: DATA, env })).toMatchObject({ kind: 'installer' });
      expect(resolve({ isPackaged: true, isInstalled: false, dataDir: DATA, env })).toMatchObject({ kind: 'portable' });
    });

    it('needs the value 1', () => {
      expect(resolve({ isPackaged: false, env: { VBLIS_UPDATE_DRY_RUN: 'true' }, userDataDir: 'U' })).toMatchObject({ kind: 'dev' });
    });

    it('is dev without any folder to use', () => {
      expect(resolve({ isPackaged: false, env, dataDir: null, userDataDir: null })).toMatchObject({ kind: 'dev', downloadDir: null });
    });
  });

  describe('the key file', () => {
    const readFile = vi.fn(() => 'PEM FROM FILE');
    const env = { VBLIS_UPDATE_PUBLIC_KEY_FILE: 'C:\\keys\\test.pem' };

    it('replaces the key in dev', () => {
      expect(resolveUpdateConfig({ isPackaged: false, env, readFile, logger: quiet }).publicKeyPem).toBe('PEM FROM FILE');
      expect(readFile).toHaveBeenCalledWith('C:\\keys\\test.pem', 'utf8');
    });

    it('is ignored by a packaged build', () => {
      readFile.mockClear();
      expect(resolveUpdateConfig({ isPackaged: true, isInstalled: true, dataDir: DATA, env, readFile, logger: quiet }).publicKeyPem).toBe(UPDATE_PUBLIC_KEY_PEM);
      expect(readFile).not.toHaveBeenCalled();
    });

    it('keeps the shipped key when the file cannot be read', () => {
      expect(resolve({ isPackaged: false, env }).publicKeyPem).toBe(UPDATE_PUBLIC_KEY_PEM);
    });
  });

  describe('the releases address', () => {
    it('is replaced in any build', () => {
      const env = { VBLIS_UPDATE_RELEASES_URL: 'http://127.0.0.1:8123/releases' };
      expect(resolve({ isPackaged: false, env }).releasesUrl).toBe('http://127.0.0.1:8123/releases');
      expect(resolve({ isPackaged: true, isInstalled: true, dataDir: DATA, env }).releasesUrl).toBe('http://127.0.0.1:8123/releases');
    });

    it('is not replaced by an address that is not allowed', () => {
      const warn = vi.fn();
      const config = resolveUpdateConfig({ isPackaged: false, env: { VBLIS_UPDATE_RELEASES_URL: 'http://example.com/releases' }, logger: { warn } });
      expect(config.releasesUrl).toBe(RELEASES_URL);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });
});
