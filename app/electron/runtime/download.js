// Downloads one pack part: resumable, verified, cancellable.
//
// Files in the downloads folder, per part:
//   <name>.partial  the bytes received so far
//   <name>.json     {url, size, etag, sha256}: what the partial file belongs to ("etag" is the strong
//                   ETag, or Last-Modified when the server sends none; it is the If-Range validator)
//   <name>          the complete, verified part (renamed from .partial)
//
// The fetch function is injected: production passes Electron's net.fetch (system proxy and
// certificates), tests pass Node's fetch. A resume always asks for the ORIGINAL url again, because the
// redirect targets (GitHub's release assets) expire; Response.url is not used (Electron leaves it
// empty after a redirect).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { RuntimeError, cancelledError, fromFsError, throwIfAborted } from './errors.js';
import { abortableSleep, feedHash, freeBytes, hashFile, pathExists, removeTree, renameWithRetry } from './fsutil.js';

export const STALL_MS = 30_000;
export const RETRY_BACKOFF_MS = [2000, 5000, 15000];
const MAX_RESTARTS = 4;

// Speed over a sliding window; used for downloads and for extraction
export function createSpeedMeter({ windowMs = 5000, now = Date.now } = {}) {
  const samples = [];
  const meter = {
    sample(bytes) {
      const time = now();
      samples.push({ time, bytes });
      while (samples.length > 2 && time - samples[0].time > windowMs) samples.shift();
    },
    speed() {
      if (samples.length < 2) return 0;
      const first = samples[0];
      const last = samples[samples.length - 1];
      const seconds = (last.time - first.time) / 1000;
      return seconds > 0 ? Math.max(0, (last.bytes - first.bytes) / seconds) : 0;
    },
    eta(bytesLeft) {
      const speed = meter.speed();
      return speed > 0 && bytesLeft >= 0 ? Math.ceil(bytesLeft / speed) : null;
    },
    reset() {
      samples.length = 0;
    },
  };
  return meter;
}

const partialPathOf = (dir, part) => path.join(dir, `${part.name}.partial`);
const metaPathOf = (dir, part) => path.join(dir, `${part.name}.json`);
const finalPathOf = (dir, part) => path.join(dir, part.name);

async function fileSize(file) {
  try {
    const stats = await fs.promises.stat(file);
    return stats.isFile() ? stats.size : null;
  } catch {
    return null;
  }
}

// Bytes still to download for these parts (a complete file counts as nothing, a partial as its size)
export async function remainingDownloadBytes(dir, parts) {
  let remaining = 0;
  for (const part of parts) {
    const complete = await fileSize(finalPathOf(dir, part));
    if (complete === part.size) continue;
    const partial = await fileSize(partialPathOf(dir, part));
    remaining += part.size - (partial !== null && partial < part.size ? partial : 0);
  }
  return remaining;
}

// disk_full unless there is room for what is left to download, the unpacked packs and 10% more
export async function checkFreeSpace({ dir, downloadBytes, unpackedBytes, statfs }) {
  const needed = Math.ceil((downloadBytes + unpackedBytes) * 1.1);
  const free = await freeBytes(dir, statfs);
  if (free !== null && free < needed) {
    throw new RuntimeError('disk_full', `Needs about ${needed} bytes, only ${free} bytes are free.`);
  }
  return { needed, free };
}

async function readMeta(dir, part) {
  try {
    const meta = JSON.parse(await fs.promises.readFile(metaPathOf(dir, part), 'utf8'));
    if (meta && meta.size === part.size && meta.sha256 === part.sha256) return meta;
  } catch {
    // none or damaged
  }
  return null;
}

async function writeMeta(dir, part, url, etag) {
  const meta = { url, size: part.size, etag, sha256: part.sha256 };
  await fs.promises.writeFile(metaPathOf(dir, part), JSON.stringify(meta), 'utf8');
}

// The If-Range validator a response offers: a strong ETag, else Last-Modified
function validatorOf(headers) {
  const etag = headers.get('etag');
  if (etag && !/^W\//.test(etag)) return etag;
  return headers.get('last-modified') || null;
}

// Runs an fs call; its failure becomes a RuntimeError (disk_full or io_error) that is never retried
const guarded = async (fn) => {
  try {
    return await fn();
  } catch (error) {
    throw fromFsError(error);
  }
};

// The next attempt starts over (a 200 for a range request, a 416, a Content-Range that doesn't fit)
class RestartSignal extends Error {}

// Checks a complete .partial against the manifest hash and moves it into place.
async function finishPart({ dir, part, digest, sleep }) {
  if (digest !== part.sha256) {
    await fs.promises.rm(partialPathOf(dir, part), { force: true });
    await fs.promises.rm(metaPathOf(dir, part), { force: true });
    throw new RuntimeError('hash_mismatch', `${part.name} does not match its SHA-256.`);
  }
  try {
    await renameWithRetry(partialPathOf(dir, part), finalPathOf(dir, part), { sleep });
    await fs.promises.rm(metaPathOf(dir, part), { force: true });
  } catch (error) {
    throw fromFsError(error);
  }
  return finalPathOf(dir, part);
}

/**
 * Downloads `part` ({name, size, sha256}) from `url` into `dir`; returns the path of the verified file.
 * Throws RuntimeError: network, disk_full, io_error, hash_mismatch, cancelled.
 * onProgress({bytesDone, bytesTotal, speedBps, etaSeconds}) is throttled.
 */
export async function downloadPart({
  part,
  url,
  dir,
  fetch: fetchFn,
  signal,
  onProgress,
  stallMs = STALL_MS,
  backoffMs = RETRY_BACKOFF_MS,
  progressIntervalMs = 250,
  sleep = abortableSleep,
  now = Date.now,
}) {
  throwIfAborted(signal);
  try {
    await fs.promises.mkdir(dir, { recursive: true });
  } catch (error) {
    throw fromFsError(error);
  }

  const meter = createSpeedMeter({ now });
  let lastEmit = 0;
  const emit = (bytesDone, force = false) => {
    meter.sample(bytesDone);
    if (!onProgress) return;
    const time = now();
    if (!force && time - lastEmit < progressIntervalMs) return;
    lastEmit = time;
    onProgress({ bytesDone, bytesTotal: part.size, speedBps: meter.speed(), etaSeconds: meter.eta(part.size - bytesDone) });
  };

  // 1. A complete file from an earlier run
  const completeSize = await fileSize(finalPathOf(dir, part));
  if (completeSize !== null) {
    if (completeSize === part.size) {
      const { sha256 } = await hashFile(finalPathOf(dir, part), { signal });
      if (sha256 === part.sha256) {
        emit(part.size, true);
        return finalPathOf(dir, part);
      }
    }
    await fs.promises.rm(finalPathOf(dir, part), { force: true });
  }

  // 2. A partial file: resume it only if it belongs to this part and is shorter than the part
  let received = 0;
  let hash = crypto.createHash('sha256');
  let validator = null;
  const resetPartial = async () => {
    received = 0;
    hash = crypto.createHash('sha256');
    validator = null;
    await fs.promises.rm(partialPathOf(dir, part), { force: true });
    await fs.promises.rm(metaPathOf(dir, part), { force: true });
  };
  try {
    const partialSize = await fileSize(partialPathOf(dir, part));
    const meta = await readMeta(dir, part);
    if (partialSize !== null && meta && partialSize <= part.size && (partialSize === part.size || meta.etag)) {
      await feedHash(hash, partialPathOf(dir, part), { signal });
      received = partialSize;
      validator = meta.etag ?? null;
    } else {
      await resetPartial();
    }
  } catch (error) {
    if (error instanceof RuntimeError) throw error;
    throw fromFsError(error);
  }
  if (received === part.size) {
    emit(received, true);
    return finishPart({ dir, part, digest: hash.digest('hex'), sleep });
  }

  // 3. One request; returns when the whole part is on disk, throws otherwise
  let restarts = 0;
  let progressed = false;
  const attempt = async () => {
    if (received > 0 && !validator) await guarded(resetPartial); // nothing to prove it is still the same file
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    signal?.addEventListener('abort', onCallerAbort, { once: true });
    let stalled = false;
    let timer = null;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        controller.abort();
      }, stallMs);
    };
    const aborted = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error(stalled ? 'stalled' : 'aborted')), { once: true });
    });
    aborted.catch(() => {});
    let handle = null;
    try {
      const headers = {};
      if (received > 0) {
        headers.Range = `bytes=${received}-`;
        headers['If-Range'] = validator;
      }
      arm();
      const response = await Promise.race([fetchFn(url, { headers, signal: controller.signal, cache: 'no-store' }), aborted]);

      if (response.status === 416) {
        await guarded(resetPartial);
        throw new RestartSignal('416');
      }
      if (response.status === 200 && received > 0) {
        await guarded(resetPartial);
        // the same response is used as a fresh start below
      } else if (response.status === 206) {
        const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/i.exec(response.headers.get('content-range') ?? '');
        if (!range || Number(range[1]) !== received || (range[3] !== '*' && Number(range[3]) !== part.size)) {
          await guarded(resetPartial);
          throw new RestartSignal('bad Content-Range');
        }
      } else if (response.status !== 200) {
        const detail = `HTTP ${response.status}`;
        const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
        response.body?.cancel?.().catch(() => {});
        throw retryable ? new Error(detail) : new RuntimeError('network', `${detail} for ${part.name}`);
      }

      const length = Number(response.headers.get('content-length'));
      const encoded = !!response.headers.get('content-encoding');
      if (!encoded && response.headers.has('content-length') && Number.isFinite(length) && received + length !== part.size) {
        response.body?.cancel?.().catch(() => {});
        await guarded(resetPartial);
        throw new RuntimeError('hash_mismatch', `${part.name} has ${received + length} bytes, expected ${part.size}.`);
      }
      if (response.status === 200) validator = validatorOf(response.headers);
      await guarded(async () => {
        await writeMeta(dir, part, url, validator);
        handle = await fs.promises.open(partialPathOf(dir, part), received > 0 ? 'r+' : 'w');
        if (received > 0) await handle.truncate(received);
      });
      const reader = response.body.getReader();
      emit(received, true);
      for (;;) {
        arm();
        const { done, value } = await Promise.race([reader.read(), aborted]);
        if (done) break;
        if (received + value.length > part.size) {
          controller.abort();
          await handle.close();
          handle = null;
          await guarded(resetPartial);
          throw new RuntimeError('hash_mismatch', `${part.name} is larger than expected.`);
        }
        await guarded(() => handle.write(value, 0, value.length, received));
        hash.update(value);
        received += value.length;
        progressed = true;
        emit(received);
      }
      clearTimeout(timer);
      if (received < part.size) throw new Error('the connection closed early');
      emit(received, true);
      await guarded(() => handle.close());
      handle = null;
      return await finishPart({ dir, part, digest: hash.digest('hex'), sleep });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onCallerAbort);
      if (handle) await handle.close().catch(() => {});
      if (!controller.signal.aborted) controller.abort(); // frees the connection
    }
  };

  // 4. Attempts with backoff; an attempt that got bytes resets the count
  let failures = 0;
  for (;;) {
    throwIfAborted(signal);
    progressed = false;
    try {
      return await attempt();
    } catch (error) {
      if (signal?.aborted) throw cancelledError();
      if (error instanceof RestartSignal) {
        restarts += 1;
        if (restarts > MAX_RESTARTS) throw new RuntimeError('network', `The server keeps refusing to resume ${part.name}.`);
        continue;
      }
      if (error instanceof RuntimeError) throw error;
      if (progressed) failures = 0;
      if (failures >= backoffMs.length) {
        // undici hides the real reason in error.cause ("fetch failed" alone says nothing)
        const reason = [error?.message, error?.cause?.code, error?.cause?.message].filter(Boolean).join(': ') || 'unknown error';
        throw new RuntimeError('network', `Could not download ${part.name}: ${reason}`);
      }
      await sleep(backoffMs[failures], signal);
      failures += 1;
    }
  }
}

// Removes what the downloads folder holds for these parts (after a successful install)
export async function deleteDownloads(dir, parts) {
  for (const part of parts) {
    for (const file of [finalPathOf(dir, part), partialPathOf(dir, part), metaPathOf(dir, part)]) {
      await fs.promises.rm(file, { force: true }).catch(() => {});
    }
  }
}

export async function removeDownloadsFolder(dir) {
  if (await pathExists(dir)) await removeTree(dir);
}
