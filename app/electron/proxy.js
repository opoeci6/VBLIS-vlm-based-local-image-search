// The proxy setting: use the system's, none, or one HTTP proxy the user types in. The choice lives in
// one small file (<userData>\proxy-settings.json). The main process applies it to Electron's default
// session (the updater's and the runtime packs' net.fetch go through that session), and the Python
// backend gets only the file's path (VBLIS_PROXY_FILE) and reads it for each request, so a change
// needs no restart. Nothing here imports 'electron': the session is handed in, so tests run without it.
// The renderer is not trusted: the address is validated here, and only HTTP proxies without a user
// name or password are accepted (a password would have to be stored, and shown, somewhere).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class ProxyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProxyError';
  }
}

// Addresses that never go through the proxy: this computer and the home network. A proxy at home or
// at work can't reach them, and the window's own requests to http://127.0.0.1:8000 must stay direct.
// Chromium's syntax (CIDR blocks without brackets). api/ has the same rule for the Python side.
export const PROXY_BYPASS_RULES = [
  '<local>',
  '*.local',
  'localhost',
  '127.0.0.0/8',
  '[::1]',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  'fc00::/7',
  'fe80::/10',
].join(';');

const MAX_ADDRESS_LENGTH = 512;
const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):\/\//i;
const BRACKETED_HOST_PORT = /^(\[[0-9a-f:.]+\]):(\d+)$/i;
const PLAIN_HOST_PORT = /^([a-z0-9._-]+):(\d+)$/i;

// "host:port" or "http://host:port" (spaces around it and one trailing "/" are fine). Returns
// "http://host:port" with the port always present and the host in lower case. new URL() is used to
// check and normalise the host only: it drops the default port ":80", which this form must keep.
export function normalizeProxyAddress(input) {
  if (typeof input !== 'string') throw new ProxyError('The proxy address is empty.');
  let text = input.trim();
  if (text.length === 0) throw new ProxyError('The proxy address is empty.');
  if (text.length > MAX_ADDRESS_LENGTH) throw new ProxyError('The proxy address is too long.');
  if (/\s/.test(text) || [...text].some((char) => char <= '\u001f' || char === '\u007f')) throw new ProxyError('The proxy address must not contain spaces.');

  const scheme = SCHEME_PATTERN.exec(text);
  if (scheme) {
    if (scheme[1].toLowerCase() !== 'http') {
      throw new ProxyError('Only HTTP proxies are supported (http://host:port).');
    }
    text = text.slice(scheme[0].length);
  }
  if (/[?#]/.test(text)) throw new ProxyError('The proxy address must not contain "?" or "#".');
  if (text.endsWith('/')) text = text.slice(0, -1);
  if (text.includes('@')) throw new ProxyError('The proxy address must not contain a user name or password.');
  if (text.includes('/')) throw new ProxyError('The proxy address must not contain a path.');

  const match = BRACKETED_HOST_PORT.exec(text) ?? PLAIN_HOST_PORT.exec(text);
  if (!match) throw new ProxyError('The proxy address must look like host:port.');
  const port = Number(match[2]);
  if (!(port >= 1 && port <= 65535)) throw new ProxyError('The proxy port must be between 1 and 65535.');

  let hostname;
  try {
    hostname = new URL(`http://${match[1]}`).hostname;
  } catch {
    throw new ProxyError('The proxy host is not valid.');
  }
  if (!hostname) throw new ProxyError('The proxy host is not valid.');
  return `http://${hostname}:${port}`;
}

// {mode:'system'|'none'} or {mode:'custom', address}; anything else is refused. Returns the stored form.
export function parseProxyChoice(choice) {
  if (!choice || typeof choice !== 'object' || Array.isArray(choice)) throw new ProxyError('Unknown proxy choice.');
  if (choice.mode === 'system' || choice.mode === 'none') return { mode: choice.mode, address: null };
  if (choice.mode === 'custom') return { mode: 'custom', address: normalizeProxyAddress(choice.address) };
  throw new ProxyError('Unknown proxy choice.');
}

const SYSTEM_SETTINGS = Object.freeze({ mode: 'system', address: null });

// Missing, unreadable or damaged: the system's proxy, which is what the app used before this setting
export function readProxySettings(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (data?.mode === 'none') return { mode: 'none', address: null };
    if (data?.mode === 'custom') return { mode: 'custom', address: normalizeProxyAddress(data.address) };
  } catch {
    // missing or damaged: the system's proxy
  }
  return { ...SYSTEM_SETTINGS };
}

// Temp file + rename, so a crash never leaves half a file (the backend reads it at any moment).
// Returns false when it can't be written.
export function writeProxySettings(file, settings) {
  const temp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify({ mode: settings.mode, address: settings.address ?? null }, null, 2), 'utf8');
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

// What Electron's session.setProxy wants. A single "host:port" in proxyRules is used for http and
// https alike.
export function chromiumProxyConfig(settings) {
  if (settings.mode === 'none') return { mode: 'direct' };
  if (settings.mode === 'custom') {
    return {
      mode: 'fixed_servers',
      proxyRules: settings.address.replace(/^http:\/\//, ''),
      proxyBypassRules: PROXY_BYPASS_RULES,
    };
  }
  return { mode: 'system' };
}

// session.resolveProxy answers like a PAC script: "PROXY 1.2.3.4:80; DIRECT". Only the first entry is
// what is tried first, so that is what is reported. null when the text is empty or not understood.
export function parseResolvedProxy(text) {
  if (typeof text !== 'string') return null;
  const [type, hostPort, ...rest] = (text.split(';')[0] ?? '').trim().split(/\s+/);
  if (!type || rest.length > 0) return null;
  const keyword = type.toUpperCase();
  if (keyword === 'DIRECT' && !hostPort) return 'direct';
  if (!hostPort) return null;
  switch (keyword) {
    case 'PROXY':
      return hostPort;
    case 'HTTPS':
      return `https://${hostPort}`;
    case 'SOCKS5':
      return `socks5://${hostPort}`;
    case 'SOCKS4':
    case 'SOCKS': // like in PAC files, SOCKS alone means version 4
      return `socks4://${hostPort}`;
    default:
      return null;
  }
}

// Any address on the internet will do; github.com is where updates and packs come from
const PROBE_URL = 'https://github.com/';

export function createProxyController({ session, file, logger = console, resolveTimeoutMs = 3000 }) {
  let current = readProxySettings(file);
  let queue = Promise.resolve();

  const settings = () => ({ mode: current.mode, address: current.address });

  // No session.closeAllConnections() here: it would cut the window's own requests to the backend and
  // running downloads. Chromium keeps its connections per proxy, so new requests use the new route.
  async function apply() {
    try {
      await session.setProxy(chromiumProxyConfig(current));
    } catch (error) {
      logger.error('[Proxy] Could not apply the proxy setting:', error);
    }
  }

  // Automatic detection (WPAD) can hang, so the wait is limited
  async function resolveSystemProxy() {
    let timer;
    try {
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), resolveTimeoutMs);
      });
      const text = await Promise.race([Promise.resolve(session.resolveProxy(PROBE_URL)), timeout]);
      return parseResolvedProxy(text);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function get() {
    const { mode, address } = current;
    let effective;
    if (mode === 'none') effective = 'direct';
    else if (mode === 'custom') effective = address.replace(/^http:\/\//, '');
    else effective = await resolveSystemProxy();
    return { mode, address, effective };
  }

  async function setNow(choice) {
    let next;
    try {
      next = parseProxyChoice(choice);
    } catch {
      return { success: false, error: 'invalid_address' };
    }
    const previous = current;
    if (!writeProxySettings(file, next)) return { success: false, error: 'failed' };
    try {
      await session.setProxy(chromiumProxyConfig(next));
    } catch (error) {
      logger.error('[Proxy] Could not apply the proxy setting:', error);
      // the old route stays in force, so the file must say so too
      if (!writeProxySettings(file, previous)) logger.error('[Proxy] Could not restore the proxy file.');
      return { success: false, error: 'failed' };
    }
    current = next;
    return { success: true, proxy: await get() };
  }

  // One at a time: two quick saves must not interleave their file and session changes
  function set(choice) {
    const run = queue.then(() => setNow(choice));
    queue = run.catch(() => {});
    return run;
  }

  return { settings, apply, get, set };
}

// The renderer's side. handleTrusted (main.js) lets only our own page call these.
export function registerProxyIpc({ handleTrusted, controller }) {
  handleTrusted('proxy:get', () => controller.get());
  handleTrusted('proxy:set', (_event, choice) => controller.set(choice));
}
