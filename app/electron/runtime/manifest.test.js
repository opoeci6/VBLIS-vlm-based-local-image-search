// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { missingPacks, packsParts, referencedPackDirs, validateManifest, variantNames, variantPacks, variantSizes, readEmbeddedManifest } from './manifest.js';
import { makeManifest } from './test-helpers.js';

const fresh = () => structuredClone(makeManifest().raw);

describe('validateManifest', () => {
  it('accepts a good manifest and normalises it', () => {
    const manifest = validateManifest(makeManifest().raw);
    expect(variantNames(manifest)).toEqual(['cuda', 'cpu', 'dml']);
    expect(manifest.baseUrl).toBe('http://127.0.0.1:1/');
    expect(variantPacks(manifest, 'cpu').map((pack) => pack.kind)).toEqual(['base', 'torch-cpu']);
  });

  it('accepts the JSON text too', () => {
    expect(validateManifest(JSON.stringify(makeManifest().raw)).schema).toBe(1);
  });

  it.each([
    ['null', () => null],
    ['not an object', () => 'hello'],
    ['schema 2', (m) => ({ ...m, schema: 2 })],
    ['no python', (m) => ({ ...m, python: '' })],
    ['http base_url on a real host', (m) => ({ ...m, base_url: 'http://example.com/' })],
    ['base_url with credentials', (m) => ({ ...m, base_url: 'https://user:pw@example.com/' })],
    ['release_page not https', (m) => ({ ...m, release_page: 'http://example.com/' })],
    ['release_page garbage', (m) => ({ ...m, release_page: 'nope' })],
    ['no packs', (m) => ({ ...m, packs: {} })],
    ['no variants', (m) => ({ ...m, variants: {} })],
  ])('rejects %s', (_label, change) => {
    expect(() => validateManifest(change(fresh()))).toThrow();
  });

  const mutatePack = (change) => {
    const manifest = fresh();
    const key = Object.keys(manifest.packs)[0];
    change(manifest.packs[key], manifest, key);
    return manifest;
  };

  it.each([
    ['an id that is not 16 hex digits', (pack) => { pack.id = 'XYZ'; }],
    ['an upper-case id', (pack) => { pack.id = pack.id.toUpperCase(); }],
    ['a key that is not <kind>-<id>', (pack, manifest, key) => { manifest.packs[`${key}0`] = pack; delete manifest.packs[key]; }],
    ['an unknown kind', (pack) => { pack.kind = 'torch-rocm'; }],
    ['negative unpacked_bytes', (pack) => { pack.unpacked_bytes = -1; }],
    ['fractional files', (pack) => { pack.files = 1.5; }],
    ['no parts', (pack) => { pack.parts = []; }],
    ['a part with a path in its name', (pack) => { pack.parts[0].name = '../evil.tar.xz'; }],
    ['a part name with a space', (pack) => { pack.parts[0].name = 'a b.tar.xz'; }],
    ['a part named ..', (pack) => { pack.parts[0].name = '..'; }],
    ['a Windows device name as the part name', (pack) => { pack.parts[0].name = 'NUL.tar.xz.001'; }],
    ['a device name in lower case', (pack) => { pack.parts[0].name = 'com1.tar.xz'; }],
    ['a part name ending with a dot', (pack) => { pack.parts[0].name = 'part.tar.xz.'; }],
    ['a part name with a colon', (pack) => { pack.parts[0].name = 'c:part.tar.xz'; }],
    ['a pack folder that is a device name', (pack, manifest, key) => {
      manifest.packs[`${key}.`] = pack;
      delete manifest.packs[key];
    }],
    ['a part name ending .partial', (pack) => { pack.parts[0].name = 'x.partial'; }],
    ['a part name ending .json', (pack) => { pack.parts[0].name = 'x.json'; }],
    ['a zero size', (pack) => { pack.parts[0].size = 0; }],
    ['a size as text', (pack) => { pack.parts[0].size = '100'; }],
    ['a short sha256', (pack) => { pack.parts[0].sha256 = 'abc'; }],
    ['an upper-case sha256', (pack) => { pack.parts[0].sha256 = pack.parts[0].sha256.toUpperCase(); }],
  ])('rejects a pack with %s', (_label, change) => {
    expect(() => validateManifest(mutatePack(change))).toThrow();
  });

  it('rejects the same part name in two packs, whatever the case', () => {
    const manifest = fresh();
    const [a, b] = Object.values(manifest.packs);
    b.parts[0].name = a.parts[0].name.toUpperCase();
    expect(() => validateManifest(manifest)).toThrow(/used twice/);
  });

  it.each([
    ['an unknown variant name', (m) => { m.variants.gpu = m.variants.cpu; }],
    ['a variant with an unknown pack', (m) => { m.variants.cpu.packs[1] = 'torch-cpu-0000000000000000'; }],
    ['a variant with one pack', (m) => { m.variants.cpu.packs = [m.variants.cpu.packs[0]]; }],
    ['a variant listing a pack twice', (m) => { m.variants.cpu.packs = [m.variants.cpu.packs[0], m.variants.cpu.packs[0]]; }],
    ['an engine pack first', (m) => { m.variants.cpu.packs.reverse(); }],
    ['an unknown engine', (m) => { m.variants.cpu.engine = 'jax'; }],
  ])('rejects %s', (_label, change) => {
    const manifest = fresh();
    change(manifest);
    expect(() => validateManifest(manifest)).toThrow();
  });

  it('accepts a manifest with fewer variants', () => {
    const manifest = fresh();
    delete manifest.variants.dml;
    expect(variantNames(validateManifest(manifest))).toEqual(['cuda', 'cpu']);
  });
});

describe('sizes', () => {
  const { raw, packs } = makeManifest();
  const manifest = validateManifest(raw);

  it('counts only the parts that are not installed', () => {
    const base = packs.base.key;
    const all = variantSizes(manifest, 'cpu');
    const withBase = variantSizes(manifest, 'cpu', new Set([base]));
    expect(all.engine).toBe('torch');
    expect(all.installed).toBe(false);
    expect(all.downloadBytes).toBe(2100 + 1800);
    expect(withBase.downloadBytes).toBe(1800);
    expect(withBase.unpackedBytes).toBe(all.unpackedBytes);
    expect(variantSizes(manifest, 'cpu', new Set([base, packs['torch-cpu'].key]))).toMatchObject({ downloadBytes: 0, installed: true });
  });

  it('lists the missing packs and their parts', () => {
    expect(missingPacks(manifest, 'dml', new Set([packs.base.key])).map((pack) => pack.kind)).toEqual(['ort-dml']);
    expect(packsParts(variantPacks(manifest, 'cuda')).map((part) => part.packKind)).toEqual(['base', 'base', 'torch-cuda']);
    expect(referencedPackDirs(manifest).size).toBe(4);
  });
});

describe('the embedded manifest', () => {
  it('is null when the build defined nothing', () => {
    expect(readEmbeddedManifest()).toBeNull();
  });
});
