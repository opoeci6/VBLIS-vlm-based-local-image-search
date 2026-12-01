// One rule for every name that ends up on a Windows disk: part names, pack folder names and the
// relative paths a pack marker lists (api/runtime_extract.py applies the same rule to archive members).

const MAX_COMPONENT = 255;
const FORBIDDEN_CHARS = /[<>:"/\\|?*]/;
const RESERVED = new Set([
  'CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$',
  ...[...'123456789¹²³'].flatMap((digit) => [`COM${digit}`, `LPT${digit}`]),
]);

const hasControlCharacter = (text) => [...text].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

// One file or folder name: no separators, no Windows-forbidden characters, no trailing dot or space,
// not "." or "..", not a device name (CON, NUL, COM1 ..., with or without an extension)
export function isSafeComponent(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > MAX_COMPONENT) return false;
  if (name === '.' || name === '..') return false;
  if (FORBIDDEN_CHARS.test(name) || hasControlCharacter(name)) return false;
  if (name.endsWith('.') || name.endsWith(' ')) return false;
  if (RESERVED.has(name.split('.')[0].replace(/ +$/, '').toUpperCase())) return false;
  return true;
}

// A path relative to a pack folder, written with "/": every component is a safe name
export function isSafeRelativePosixPath(relative) {
  if (typeof relative !== 'string' || relative.length === 0) return false;
  return relative.split('/').every(isSafeComponent);
}
