// Versions as the updater reads them: semver 2.0 without build metadata, with an optional leading "v"
// (tags are v0.10.1 and v0.10.1-rc.1). Anything else is not a version.
const NUMERIC = /^(0|[1-9]\d*)$/;
const CORE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const PRERELEASE_ID = /^[0-9A-Za-z-]+$/;

// {major, minor, patch, prerelease: string[], text} or null. `text` is the version without the "v".
export function parseVersion(input) {
  if (typeof input !== 'string' || input.length === 0 || input.length > 128) return null;
  const body = input.startsWith('v') ? input.slice(1) : input;
  const dash = body.indexOf('-');
  const core = dash === -1 ? body : body.slice(0, dash);
  const match = CORE.exec(core);
  if (!match) return null;
  const numbers = [match[1], match[2], match[3]].map(Number);
  if (!numbers.every(Number.isSafeInteger)) return null;

  let prerelease = [];
  if (dash !== -1) {
    prerelease = body.slice(dash + 1).split('.');
    for (const id of prerelease) {
      if (!PRERELEASE_ID.test(id)) return null;
      // numeric identifiers have no leading zeros ("01" is not a version)
      if (/^\d+$/.test(id) && !NUMERIC.test(id)) return null;
    }
  }
  return { major: numbers[0], minor: numbers[1], patch: numbers[2], prerelease, text: body };
}

const asVersion = (value) => (typeof value === 'string' ? parseVersion(value) : value);

export function isPrerelease(version) {
  const parsed = asVersion(version);
  return !!parsed && parsed.prerelease.length > 0;
}

// Digit strings without leading zeros: longer is bigger, equal length compares as text
const compareNumericText = (a, b) => (a.length !== b.length ? Math.sign(a.length - b.length) : a < b ? -1 : a > b ? 1 : 0);

function comparePrereleaseId(a, b) {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) return compareNumericText(a, b);
  if (aNumeric) return -1; // numeric identifiers are lower than alphanumeric ones
  if (bNumeric) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

// -1, 0 or 1 by semver precedence. Throws for something that is not a version.
export function compareVersions(a, b) {
  const left = asVersion(a);
  const right = asVersion(b);
  if (!left || !right) throw new TypeError('Not a version.');
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  // a version without a prerelease is higher than the same one with it
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return Math.sign(right.prerelease.length - left.prerelease.length);
  }
  const shared = Math.min(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < shared; index += 1) {
    const result = comparePrereleaseId(left.prerelease[index], right.prerelease[index]);
    if (result !== 0) return result;
  }
  return Math.sign(left.prerelease.length - right.prerelease.length);
}
