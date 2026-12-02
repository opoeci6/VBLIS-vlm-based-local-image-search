// Where the runtime packs are downloaded from, and the user's choice of source
// (<userData>\runtime-settings.json). Nothing here trusts the renderer: the source is validated, and
// every downloaded byte is checked against the SHA-256 in the manifest whatever the host.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class SourceError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SourceError';
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

// "https://host/path" (any host) or "http://" to the loopback address only (tests, a local mirror),
// no credentials, query or fragment (a part name is appended). Returns the address ending in "/".
export function normalizeSourceUrl(input) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 2048) {
    throw new SourceError('The address is empty or too long.');
  }
  // a lone "?" or "#" leaves url.search and url.hash empty, so look at the text itself
  if (/[?#]/.test(input)) throw new SourceError('The address must not contain "?" or "#".');
  let url;
  try {
    url = new URL(input.trim());
  } catch {
    throw new SourceError('The address is not a valid URL.');
  }
  const secure = url.protocol === 'https:';
  if (!secure && !(url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) {
    throw new SourceError('The address must start with https:// (http:// only works for this computer).');
  }
  if (!url.hostname) throw new SourceError('The address has no host.');
  if (url.username || url.password) throw new SourceError('The address must not contain a user name or password.');
  if (url.search || url.hash || /[?#]/.test(url.href)) throw new SourceError('The address must not contain "?" or "#".');
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url.href;
}

// {kind:'github'} or {kind:'custom', url}; anything else is refused. Returns the stored form.
export function parseSourceChoice(choice) {
  if (!choice || typeof choice !== 'object' || Array.isArray(choice)) throw new SourceError('Unknown download source.');
  if (choice.kind === 'github') return { kind: 'github', url: null };
  if (choice.kind === 'custom') return { kind: 'custom', url: normalizeSourceUrl(choice.url) };
  throw new SourceError('Unknown download source.');
}

export function readRuntimeSettings(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const source = data?.packsSource;
    if (source?.kind === 'custom') return { packsSource: { kind: 'custom', url: normalizeSourceUrl(source.url) } };
  } catch {
    // missing or damaged: the default source
  }
  return { packsSource: { kind: 'github', url: null } };
}

// Temp file + rename, so a crash never leaves half a file. Returns false when it can't be written.
export function writeRuntimeSettings(file, settings) {
  const temp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(settings, null, 2), 'utf8');
    fs.renameSync(temp, file);
    return true;
  } catch {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // nothing more to do
    }
    return false;
  }
}

// env VBLIS_RUNTIME_BASE_URL (dev and tests, honoured when packaged too) > the user's custom source
// > the manifest's own address
export function effectiveBaseUrl({ env, source, manifestBaseUrl }) {
  const override = env?.VBLIS_RUNTIME_BASE_URL;
  if (override) {
    try {
      return normalizeSourceUrl(override);
    } catch (error) {
      console.warn(`[Runtime] Ignoring VBLIS_RUNTIME_BASE_URL: ${error.message}`);
    }
  }
  if (source?.kind === 'custom' && source.url) return source.url;
  return manifestBaseUrl;
}
