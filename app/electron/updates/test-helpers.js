// Shared by the tests only (nothing in the app imports this file): a fake fetch that serves a GitHub
// release list and its files from memory, and a builder for a signed release. No network, no Electron.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REPO, installerName } from './config.js';

export const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

export const makeTempDir = (prefix = 'vblis-upd-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
export const removeTempDir = (dir) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });

export const quiet = { log() {}, error() {}, warn() {} };

export function makeKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) };
}

export const downloadUrl = (tag, name) => `https://github.com/${REPO}/releases/download/${tag}/${encodeURIComponent(name)}`;

// An entry of the GitHub release list. files: {name: Buffer | size}. body: the release notes (left out when undefined)
export function releaseEntry({ tag, draft = false, prerelease = false, files = {}, htmlUrl, publishedAt = '2026-12-15T10:00:00Z', body }) {
  return {
    tag_name: tag,
    draft,
    prerelease,
    published_at: publishedAt,
    html_url: htmlUrl ?? `https://github.com/${REPO}/releases/tag/${tag}`,
    ...(body === undefined ? {} : { body }),
    assets: Object.entries(files).map(([name, content]) => ({
      name,
      size: Buffer.isBuffer(content) ? content.length : content,
      browser_download_url: downloadUrl(tag, name),
    })),
  };
}

/**
 * A fake fetch. routes: url -> one of
 *   Buffer | string        200 with that body
 *   object (not Buffer)    {status, body, headers, throws}: `throws` makes the call reject
 * Unknown urls answer 404. `calls` lists the urls asked for, `inits` their options.
 */
export function makeFetch(routes) {
  const calls = [];
  const inits = [];
  const fetchFn = async (url, init = {}) => {
    calls.push(String(url));
    inits.push(init);
    const route = routes.get(String(url));
    if (route === undefined) return new Response('not found', { status: 404 });
    if (Buffer.isBuffer(route) || typeof route === 'string') return new Response(route, { status: 200 });
    if (route.throws) throw route.throws;
    return new Response(route.body ?? null, { status: route.status ?? 200, headers: route.headers });
  };
  fetchFn.calls = calls;
  fetchFn.inits = inits;
  fetchFn.routes = routes;
  return fetchFn;
}

export const API_URL = `https://api.github.com/repos/${REPO}/releases?per_page=30`;

/**
 * A release with the files the release workflow makes, signed with `privateKey`, and the routes that serve
 * it. Returns {entry, files, routes, installer, sumsText, version}. `files` can be changed before
 * the fetch is made (tamper, drop). options:
 *   installerBytes   the installer's content (default: 2000 bytes)
 *   manifest         the runtime manifest (raw JSON object) or null for none
 *   skip             file names to leave out of the release (they stay in the hash list)
 *   unlisted         file names to leave out of the hash list (they stay in the release)
 *   body             the release notes of the list entry (left out when undefined)
 */
export function signedRelease({ version = '0.10.1', privateKey, installerBytes, manifest = null, skip = [], unlisted = [], extraFiles = {}, tag = `v${version}`, prerelease = false, body }) {
  const installer =
    installerBytes ?? Buffer.concat(Array.from({ length: 63 }, (_, block) => crypto.createHash('sha256').update(`installer-${version}-${block}`).digest()));
  const files = { [installerName(version)]: installer, ...extraFiles };
  if (manifest) files['runtime-manifest.json'] = Buffer.from(JSON.stringify(manifest));
  const sumsText = `${Object.entries(files)
    .filter(([name]) => !unlisted.includes(name))
    .map(([name, bytes]) => `${sha256(bytes)}  ${name}`)
    .join('\n')}\n`;
  files['SHA256SUMS.txt'] = Buffer.from(sumsText);
  if (privateKey) files['SHA256SUMS.txt.sig'] = Buffer.from(`${crypto.sign(null, files['SHA256SUMS.txt'], privateKey).toString('base64')}\n`);
  for (const name of skip) delete files[name];
  const entry = releaseEntry({ tag, prerelease, body, files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, bytes])) });
  const routes = new Map(Object.entries(files).map(([name, bytes]) => [downloadUrl(tag, name), bytes]));
  return { entry, files, routes, installer, sumsText, version, tag };
}

// The fetch of a test: the release list plus the routes of the releases
export function fetchFor(releases, ...signed) {
  const routes = new Map([[API_URL, JSON.stringify(releases)]]);
  for (const release of signed) for (const [url, body] of release.routes) routes.set(url, body);
  return makeFetch(routes);
}
