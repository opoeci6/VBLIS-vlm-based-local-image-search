// Finds the newest release this app may update to. The list comes from the GitHub API, which is not
// trusted: nothing in it is used beyond a version, a size and addresses that are checked here, and every
// file is later verified against the signed SHA256SUMS.txt (see signature.js, updater.js).
import { RELEASES_PAGE, RELEASES_URL, REPO } from './config.js';
import { UpdateError } from './errors.js';
import { fetchLimited } from './http.js';
import { compareVersions, isPrerelease, parseVersion } from './version.js';

const MAX_LIST_BYTES = 8 * 1024 * 1024;
const RELEASES_PREFIX = `https://github.com/${REPO}/releases/`;

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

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
 * Returns null when this app is up to date, else {version, tag, publishedAt, htmlUrl, assets}:
 * `assets` is a Map of name -> {size, url} with checked addresses only. Throws UpdateError: offline,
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
    assets,
  };
}
