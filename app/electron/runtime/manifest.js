// The runtime manifest (schema 1): which packs exist, their parts with SHA-256, and which packs make
// up each variant. It is embedded in the app at build time, so every hash comes from the signed-off
// app and not from the download host. Validated strictly, because the app trusts it.
//
// Vite replaces __VBLIS_RUNTIME_MANIFEST__ in the main bundle with the manifest (or null), see
// vite.config.js.
/* global __VBLIS_RUNTIME_MANIFEST__ */
import { normalizeSourceUrl } from './source.js';
import { packDirName } from './paths.js';
import { isSafeComponent } from './names.js';

export const VARIANT_NAMES = ['cuda', 'cpu', 'dml'];
export const PACK_KINDS = ['base', 'torch-cuda', 'torch-cpu', 'ort-dml'];
export const ENGINES = ['torch', 'onnx'];

const PACK_ID = /^[0-9a-f]{16}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PART_NAME = /^[A-Za-z0-9._-]+$/;

export class ManifestError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ManifestError';
  }
}

export function readEmbeddedManifest() {
  return typeof __VBLIS_RUNTIME_MANIFEST__ === 'undefined' ? null : __VBLIS_RUNTIME_MANIFEST__;
}

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;

function fail(message) {
  throw new ManifestError(message);
}

function validatePart(part, where, seenNames) {
  if (!isObject(part)) fail(`${where}: a part must be an object`);
  const { name, size, sha256 } = part;
  if (typeof name !== 'string' || !PART_NAME.test(name) || !isSafeComponent(name) || /\.(partial|json)$/i.test(name)) {
    fail(`${where}: bad part name ${JSON.stringify(name)}`);
  }
  if (seenNames.has(name.toLowerCase())) fail(`${where}: part name ${name} is used twice`);
  seenNames.add(name.toLowerCase());
  if (!Number.isSafeInteger(size) || size <= 0) fail(`${where}: bad size for ${name}`);
  if (typeof sha256 !== 'string' || !SHA256.test(sha256)) fail(`${where}: bad sha256 for ${name}`);
  return { name, size, sha256 };
}

// Takes the parsed manifest (or its JSON text). Returns a normalised copy; throws ManifestError.
export function validateManifest(input) {
  let raw = input;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      fail('the manifest is not valid JSON');
    }
  }
  if (!isObject(raw)) fail('there is no manifest');
  if (raw.schema !== 1) fail(`unsupported manifest schema ${JSON.stringify(raw.schema)}`);
  if (typeof raw.python !== 'string' || !raw.python) fail('"python" is missing');

  let baseUrl;
  try {
    baseUrl = normalizeSourceUrl(raw.base_url);
  } catch (error) {
    fail(`"base_url": ${error.message}`);
  }
  let releasePage;
  try {
    const url = new URL(raw.release_page);
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('not an https address');
    releasePage = url.href;
  } catch {
    fail('"release_page" must be an https address');
  }

  if (!isObject(raw.packs) || Object.keys(raw.packs).length === 0) fail('"packs" is missing');
  const seenNames = new Set();
  const packs = {};
  for (const [key, pack] of Object.entries(raw.packs)) {
    if (!isObject(pack)) fail(`pack ${key} must be an object`);
    if (!PACK_KINDS.includes(pack.kind)) fail(`pack ${key}: unknown kind ${JSON.stringify(pack.kind)}`);
    if (typeof pack.id !== 'string' || !PACK_ID.test(pack.id)) fail(`pack ${key}: bad id`);
    if (key !== packDirName(pack.kind, pack.id) || !isSafeComponent(key)) fail(`pack ${key}: the key must be <kind>-<id>`);
    if (!isCount(pack.unpacked_bytes)) fail(`pack ${key}: bad unpacked_bytes`);
    if (!isCount(pack.files)) fail(`pack ${key}: bad files`);
    if (!Array.isArray(pack.parts) || pack.parts.length === 0) fail(`pack ${key}: no parts`);
    packs[key] = {
      key,
      kind: pack.kind,
      id: pack.id,
      unpackedBytes: pack.unpacked_bytes,
      files: pack.files,
      parts: pack.parts.map((part) => validatePart(part, `pack ${key}`, seenNames)),
    };
  }

  if (!isObject(raw.variants) || Object.keys(raw.variants).length === 0) fail('"variants" is missing');
  const variants = {};
  for (const [name, variant] of Object.entries(raw.variants)) {
    if (!VARIANT_NAMES.includes(name)) fail(`unknown variant ${JSON.stringify(name)}`);
    if (!isObject(variant)) fail(`variant ${name} must be an object`);
    if (!ENGINES.includes(variant.engine)) fail(`variant ${name}: bad engine`);
    if (!Array.isArray(variant.packs) || variant.packs.length < 2) fail(`variant ${name}: needs a base pack and an engine pack`);
    const seen = new Set();
    variant.packs.forEach((key, index) => {
      if (typeof key !== 'string' || !Object.hasOwn(packs, key)) fail(`variant ${name}: unknown pack ${JSON.stringify(key)}`);
      if (seen.has(key)) fail(`variant ${name}: pack ${key} is listed twice`);
      seen.add(key);
      if ((index === 0) !== (packs[key].kind === 'base')) fail(`variant ${name}: the base pack must come first, and only first`);
    });
    variants[name] = { engine: variant.engine, packs: [...variant.packs] };
  }

  return { schema: 1, python: raw.python, baseUrl, releasePage, packs, variants };
}

// ---- helpers ------------------------------------------------------------------------------

export const variantNames = (manifest) => VARIANT_NAMES.filter((name) => Object.hasOwn(manifest.variants, name));

export const hasVariant = (manifest, name) => typeof name === 'string' && Object.hasOwn(manifest?.variants ?? {}, name);

// Pack entries of a variant, base first
export function variantPacks(manifest, variant) {
  return manifest.variants[variant].packs.map((key) => manifest.packs[key]);
}

// installedKeys: a Set of pack keys that are present and valid. Only the missing packs are listed.
export function missingPacks(manifest, variant, installedKeys = new Set()) {
  return variantPacks(manifest, variant).filter((pack) => !installedKeys.has(pack.key));
}

export const packDownloadBytes = (pack) => pack.parts.reduce((sum, part) => sum + part.size, 0);

export function packsParts(packs) {
  return packs.flatMap((pack) => pack.parts.map((part) => ({ ...part, packKey: pack.key, packKind: pack.kind })));
}

// downloadBytes: parts of the packs not yet installed. unpackedBytes: the whole variant on disk.
export function variantSizes(manifest, variant, installedKeys = new Set()) {
  const all = variantPacks(manifest, variant);
  return {
    engine: manifest.variants[variant].engine,
    downloadBytes: missingPacks(manifest, variant, installedKeys).reduce((sum, pack) => sum + packDownloadBytes(pack), 0),
    unpackedBytes: all.reduce((sum, pack) => sum + pack.unpackedBytes, 0),
    installed: all.every((pack) => installedKeys.has(pack.key)),
  };
}

// Every pack folder some variant of this manifest uses
export const referencedPackDirs = (manifest) => new Set(Object.keys(manifest.packs));
