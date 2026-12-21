// Finds the newest release this app may update to. The list comes from the GitHub API, which is not
// trusted: nothing in it is used beyond a version, a size, addresses that are checked here and the release
// notes, and every file is later verified against the signed SHA256SUMS.txt (see signature.js, updater.js).
// The notes are the first free text taken from the list: they are untrusted, cleaned by cleanNotes and
// only ever shown as plain text by the window (never as HTML, never as a link target).
import { RELEASES_PAGE, RELEASES_URL, REPO } from './config.js';
import { UpdateError } from './errors.js';
import { fetchLimited } from './http.js';
import { compareVersions, isPrerelease, parseVersion } from './version.js';

const MAX_LIST_BYTES = 8 * 1024 * 1024;
const RELEASES_PREFIX = `https://github.com/${REPO}/releases/`;

export const MAX_NOTES_CHARS = 20000;
const NOTES_CUT = '\n\n…';

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

// Line ends become \n. Control characters go (all but \n and \t), and so do the characters that change the
// direction of the text: they could make the notes read differently from what they say.
const NOT_TEXT = /(?![\n\t])\p{Cc}|[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/**
 * The release notes as safe plain text: null when there are none, else a string of at most
 * MAX_NOTES_CHARS characters, including the "..." that marks a cut (made at a line end when there is one).
 */
export function cleanNotes(body) {
  if (typeof body !== 'string') return null;
  const text = body.replace(/\r\n?/g, '\n').replace(NOT_TEXT, '').trim();
  if (!text) return null;
  if (text.length <= MAX_NOTES_CHARS) return text;

  const limit = MAX_NOTES_CHARS - NOTES_CUT.length;
  const lineEnd = text.lastIndexOf('\n', limit);
  let end = lineEnd > 0 ? lineEnd : limit;
  // never between the two halves of a character outside the basic plane
  const last = text.charCodeAt(end - 1);
  if (lineEnd <= 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end).trimEnd()}${NOTES_CUT}`;
}

// Both sides are parsed, so the encoding GitHub uses and ours compare equal
function sameUrl(a, b) {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

function sameOrigin(a, b) {
  try {
    const origin = new URL(a).origin;
    return origin !== 'null' && origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Returns null when this app is up to date, else {version, tag, publishedAt, htmlUrl, notes, assets}:
 * `assets` is a Map of name -> {size, url} with checked addresses only, `notes` the cleaned text of the
 * release (null when it has none). Throws UpdateError: offline,
 * unavailable. A `url` other than RELEASES_URL is a local test override: its assets must then be served
 * from the same origin.
 */
export async function findUpdate({ fetch: fetchFn, currentVersion, url = RELEASES_URL, signal }) {
  const overridden = url !== RELEASES_URL;
  const body = await fetchLimited({
    fetch: fetchFn,
    url,
    maxBytes: MAX_LIST_BYTES,
    signal,
    headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
  });
  let list;
  try {
    list = JSON.parse(body.toString('utf8'));
  } catch {
    throw new UpdateError('unavailable', 'The release list is not valid JSON.');
  }
  if (!Array.isArray(list)) throw new UpdateError('unavailable', 'The release list is not a list.');

  const current = parseVersion(currentVersion);
  if (!current) return null; // nothing to compare with
  const wantPrereleases = isPrerelease(current);

  let best = null;
  for (const release of list) {
    if (!isObject(release) || release.draft === true || typeof release.tag_name !== 'string') continue;
    const version = parseVersion(release.tag_name);
    if (!version) continue; // "runtime-packs" and the like
    if ((release.prerelease === true || isPrerelease(version)) && !wantPrereleases) continue;
    if (compareVersions(version, current) <= 0) continue;
    if (!best || compareVersions(version, best.version) > 0) best = { version, release };
  }
  if (!best) return null;

  const { version, release } = best;
  const tag = release.tag_name;
  const htmlUrl =
    typeof release.html_url === 'string' && (release.html_url.startsWith(RELEASES_PREFIX) || (overridden && sameOrigin(release.html_url, url)))
      ? release.html_url
      : RELEASES_PAGE;

  const assets = new Map();
  for (const asset of Array.isArray(release.assets) ? release.assets : []) {
    if (!isObject(asset) || typeof asset.name !== 'string' || typeof asset.browser_download_url !== 'string') continue;
    if (!Number.isSafeInteger(asset.size) || asset.size < 0 || assets.has(asset.name)) continue;
    const valid = overridden
      ? sameOrigin(asset.browser_download_url, url)
      : sameUrl(asset.browser_download_url, `${RELEASES_PREFIX}download/${encodeURIComponent(tag)}/${encodeURIComponent(asset.name)}`);
    if (!valid) continue;
    assets.set(asset.name, { size: asset.size, url: asset.browser_download_url });
  }

  return {
    version: version.text,
    tag,
    publishedAt: typeof release.published_at === 'string' ? release.published_at : null,
    htmlUrl,
    notes: cleanNotes(release.body),
    assets,
  };
}
