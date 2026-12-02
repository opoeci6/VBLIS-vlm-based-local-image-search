// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceError, effectiveBaseUrl, normalizeSourceUrl, parseSourceChoice, readRuntimeSettings, writeRuntimeSettings } from './source.js';
import { makeTempDir, removeTempDir } from './test-helpers.js';

describe('normalizeSourceUrl', () => {
  it.each([
    ['https://mirror.example.com/vblis', 'https://mirror.example.com/vblis/'],
    ['https://mirror.example.com/vblis/', 'https://mirror.example.com/vblis/'],
    ['https://mirror.example.com', 'https://mirror.example.com/'],
    ['  https://mirror.example.com/a/b  ', 'https://mirror.example.com/a/b/'],
    ['http://127.0.0.1:8123/', 'http://127.0.0.1:8123/'],
    ['http://localhost:9000/packs', 'http://localhost:9000/packs/'],
    ['http://[::1]:9000/', 'http://[::1]:9000/'],
  ])('accepts %s', (input, expected) => {
    expect(normalizeSourceUrl(input)).toBe(expected);
  });

  it.each([
    ['http://example.com/'],
    ['http://192.168.1.5/'],
    ['http://127.0.0.1.evil.com/'],
    ['ftp://example.com/'],
    ['file:///C:/packs/'],
    ['javascript:alert(1)'],
    ['https://user:secret@example.com/'],
    ['https://example.com/a?x=1'],
    ['https://example.com/a?'],
    ['https://example.com/a#'],
    ['https://example.com/?'],
    ['https://example.com#'],
    ['https://example.com/a/?#'],
    ['https://example.com/a#frag'],
    ['example.com/packs'],
    [''],
    [42],
    [null],
    ['https://' + 'a'.repeat(3000) + '.com/'],
  ])('rejects %s', (input) => {
    expect(() => normalizeSourceUrl(input)).toThrow(SourceError);
  });
});

describe('parseSourceChoice', () => {
  it('takes github and custom', () => {
    expect(parseSourceChoice({ kind: 'github' })).toEqual({ kind: 'github', url: null });
    expect(parseSourceChoice({ kind: 'custom', url: 'https://m.example.com/x' })).toEqual({ kind: 'custom', url: 'https://m.example.com/x/' });
  });

  it('ignores a url sent with github', () => {
    expect(parseSourceChoice({ kind: 'github', url: 'https://evil.example.com/' })).toEqual({ kind: 'github', url: null });
  });

  it.each([[null], ['github'], [[]], [{ kind: 'ftp' }], [{ kind: 'custom' }], [{ kind: 'custom', url: 'http://evil.example.com/' }]])('rejects %j', (choice) => {
    expect(() => parseSourceChoice(choice)).toThrow(SourceError);
  });
});

describe('settings file', () => {
  let dir;
  beforeEach(() => {
    dir = makeTempDir();
  });
  afterEach(() => removeTempDir(dir));

  it('defaults to github when there is no file or it is damaged', () => {
    const file = path.join(dir, 'runtime-settings.json');
    expect(readRuntimeSettings(file).packsSource).toEqual({ kind: 'github', url: null });
    fs.writeFileSync(file, '{broken');
    expect(readRuntimeSettings(file).packsSource).toEqual({ kind: 'github', url: null });
  });

  it('keeps a custom source and writes atomically', () => {
    const file = path.join(dir, 'sub', 'runtime-settings.json');
    expect(writeRuntimeSettings(file, { packsSource: { kind: 'custom', url: 'https://m.example.com/x/' } })).toBe(true);
    expect(readRuntimeSettings(file).packsSource).toEqual({ kind: 'custom', url: 'https://m.example.com/x/' });
    expect(fs.readdirSync(path.dirname(file))).toEqual(['runtime-settings.json']);
  });

  it('does not trust an edited file: a bad address falls back to github', () => {
    const file = path.join(dir, 'runtime-settings.json');
    fs.writeFileSync(file, JSON.stringify({ packsSource: { kind: 'custom', url: 'http://evil.example.com/' } }));
    expect(readRuntimeSettings(file).packsSource.kind).toBe('github');
  });

  it('reports a failed write', () => {
    const blocker = path.join(dir, 'file');
    fs.writeFileSync(blocker, '');
    expect(writeRuntimeSettings(path.join(blocker, 'settings.json'), {})).toBe(false);
  });
});

describe('effectiveBaseUrl', () => {
  const manifestBaseUrl = 'https://github.com/o/r/releases/download/runtime-packs/';
  const custom = { kind: 'custom', url: 'https://mirror.example.com/p/' };

  it('prefers the environment, then the custom source, then the manifest', () => {
    expect(effectiveBaseUrl({ env: { VBLIS_RUNTIME_BASE_URL: 'http://127.0.0.1:8000' }, source: custom, manifestBaseUrl })).toBe('http://127.0.0.1:8000/');
    expect(effectiveBaseUrl({ env: {}, source: custom, manifestBaseUrl })).toBe(custom.url);
    expect(effectiveBaseUrl({ env: {}, source: { kind: 'github', url: null }, manifestBaseUrl })).toBe(manifestBaseUrl);
  });

  it('ignores an invalid environment override', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(effectiveBaseUrl({ env: { VBLIS_RUNTIME_BASE_URL: 'http://evil.example.com/' }, source: custom, manifestBaseUrl })).toBe(custom.url);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
