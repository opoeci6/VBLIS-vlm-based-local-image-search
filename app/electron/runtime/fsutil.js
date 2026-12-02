// Small file helpers shared by the download and install code
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { RuntimeError, throwIfAborted } from './errors.js';

export function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new RuntimeError('cancelled', 'The operation was cancelled.'));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RuntimeError('cancelled', 'The operation was cancelled.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
// About 5 seconds in total: antivirus scanners often hold a freshly written folder for a moment
export const RENAME_BACKOFF_MS = [100, 200, 400, 800, 1200, 1500, 1500];

export async function renameWithRetry(from, to, { rename = fs.promises.rename, delays = RENAME_BACKOFF_MS, sleep = abortableSleep } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (!RETRY_CODES.has(error?.code) || attempt >= delays.length) throw error;
      await sleep(delays[attempt]);
    }
  }
}

export async function removeTree(target) {
  await fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export async function pathExists(target) {
  try {
    await fs.promises.access(target);
    return true;
  } catch {
    return false;
  }
}

// Feeds a file into a hash object while reading it; onBytes(bytesSoFar) is called for each chunk
export async function feedHash(hash, file, { signal, onBytes } = {}) {
  let bytes = 0;
  const stream = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
  try {
    for await (const chunk of stream) {
      throwIfAborted(signal);
      hash.update(chunk);
      bytes += chunk.length;
      onBytes?.(bytes);
    }
  } finally {
    stream.destroy();
  }
  return bytes;
}

export async function hashFile(file, options) {
  const hash = crypto.createHash('sha256');
  const bytes = await feedHash(hash, file, options);
  return { sha256: hash.digest('hex'), bytes };
}

// Write a file so that a crash never leaves half of it: temp file in the same folder, then rename
export async function writeFileAtomic(file, text) {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    await fs.promises.writeFile(temp, text, 'utf8');
    await renameWithRetry(temp, file);
  } catch (error) {
    await fs.promises.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

// Total size of the files under a folder (0 when it is not there)
export async function directorySize(dir) {
  let total = 0;
  let entries = [];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await directorySize(full);
    } else {
      try {
        total += (await fs.promises.stat(full)).size;
      } catch {
        // gone meanwhile
      }
    }
  }
  return total;
}

// Bytes available to this user on the volume of dir (nearest existing parent). null when unknown.
export async function freeBytes(dir, statfs = fs.promises.statfs) {
  let current = path.resolve(dir);
  for (;;) {
    try {
      const stats = await statfs(current);
      const free = Number(stats.bavail) * Number(stats.bsize);
      return Number.isFinite(free) ? free : null;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}
