// Installing packs: extraction by the bundled Python, the rename into place, current.json, the quick
// check at each start, verification (Repair), clean-up and matching files the user already has.
// Formats are fixed together with api/runtime_extract.py and api/runtime_boot.py.
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { RuntimeError, cancelledError, fromFsError, throwIfAborted } from './errors.js';
import { hashFile, removeTree, renameWithRetry, writeFileAtomic } from './fsutil.js';
import { PACK_DIR_PATTERN, PACK_MARKER, currentFile, packDirName, tempDirName, trashDirName } from './paths.js';
import { variantPacks } from './manifest.js';
import { isSafeRelativePosixPath } from './names.js';
import { describeStartFailure, windowsStartReason } from './appControl.js';

// ---- running the Python helper ------------------------------------------------------------

// api/runtime_extract.py's exit codes (its error line carries the code too, and wins)
const EXIT_CODE_ERRORS = {
  2: 'io_error',
  4: 'corrupt_archive',
  5: 'unsafe_member',
  6: 'too_large',
  7: 'path_too_long',
  8: 'marker_mismatch',
  9: 'io_error',
  11: 'hash_mismatch',
};
const EXTRACT_ERROR_CODES = new Set(['corrupt_archive', 'unsafe_member', 'too_large', 'path_too_long', 'marker_mismatch', 'io_error', 'hash_mismatch']);

export function mapExtractFailure(errorLine, exitCode, stderrTail = '') {
  const code = EXTRACT_ERROR_CODES.has(errorLine?.error) ? errorLine.error : (EXIT_CODE_ERRORS[exitCode] ?? 'io_error');
  const detail = errorLine?.detail || errorLine?.error || `The extraction helper exited with code ${exitCode}. ${stderrTail}`.trim();
  return new RuntimeError(code, detail);
}

// Runs the helper, calls onLine(object) for every JSON line it prints. Resolves with the exit code,
// the last error line and the end of stderr. Aborting kills the process and throws cancelled.
// A helper that cannot be started is python_missing (no such file) or python_blocked (Windows or security
// software refused it); `startReason` asks Windows why (appControl.js), tests pass a fake.
export function runHelper({ spawn = nodeSpawn, python, args, cwd, signal, onLine, startReason = windowsStartReason }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(cancelledError());
    const startFailure = async (error) => {
      const { code, detail } = await describeStartFailure({ python, error, probe: (options) => startReason(options) });
      return new RuntimeError(code, detail);
    };
    let child;
    try {
      child = spawn(python, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      return startFailure(error).then(reject);
    }
    let buffer = '';
    let errorLine = null;
    let stderrTail = '';
    let settled = false;
    let aborted = false;
    let killTimer = null;
    let startFailed = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };
    // Wait for the process to end (it may still hold files), but not forever
    const onAbort = () => {
      aborted = true;
      child.kill();
      killTimer = setTimeout(() => finish(reject, cancelledError()), 5000);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const handleLine = (line) => {
      const text = line.trim();
      if (!text) return;
      let object;
      try {
        object = JSON.parse(text);
      } catch {
        return;
      }
      if (object && typeof object === 'object') {
        if (object.error) errorLine = object;
        onLine?.(object);
      }
    };
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        handleLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
      }
    });
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });
    child.on('error', (error) => {
      startFailed = true; // 'close' follows the error; the answer is the failure, not an exit code
      startFailure(error).then((problem) => finish(reject, problem));
    });
    child.on('close', (code) => {
      if (startFailed) return;
      if (buffer) handleLine(buffer);
      if (aborted) return finish(reject, cancelledError());
      finish(resolve, { code, errorLine, stderrTail });
    });
  });
}

// ---- extraction -----------------------------------------------------------------------------

/**
 * Extracts one pack from its part files into <runtime>\.tmp-<id>-<rand>, then renames it to
 * <kind>-<id>. An older folder of that name (damaged, being repaired) is moved to .trash first.
 * onProgress({bytes, files}). Throws RuntimeError.
 */
export async function extractPack({ spawn, python, script, runtimeDir, pack, partPaths, signal, onProgress, sleep, startReason }) {
  const temp = path.join(runtimeDir, tempDirName(pack.id));
  const final = path.join(runtimeDir, packDirName(pack.kind, pack.id));
  try {
    await fs.promises.mkdir(runtimeDir, { recursive: true });
  } catch (error) {
    throw fromFsError(error);
  }
  const args = [
    '-I', '-B', '-u', script, 'extract',
    '--dest', temp,
    '--expect-id', pack.id,
    '--expect-kind', pack.kind,
    '--expect-bytes', String(pack.unpackedBytes),
    '--expect-files', String(pack.files),
    // one per part, in the same order: the extractor hashes while it reads and refuses a wrong part
    ...pack.parts.flatMap((part) => ['--part-sha256', part.sha256]),
    ...partPaths,
  ];
  if (partPaths.length !== pack.parts.length) throw new RuntimeError('io_error', 'The number of part files does not match the pack.');
  let done = false;
  try {
    const result = await runHelper({
      spawn,
      python,
      args,
      cwd: path.dirname(script),
      signal,
      startReason,
      onLine: (line) => {
        if (line.phase === 'done') done = true;
        if (line.phase === 'extract' || line.phase === 'done') onProgress?.({ bytes: line.bytes ?? 0, files: line.files ?? 0 });
      },
    });
    if (result.code !== 0 || !done) {
      throw result.code === 0
        ? new RuntimeError('io_error', 'The extraction helper ended without saying it was done.')
        : mapExtractFailure(result.errorLine, result.code, result.stderrTail);
    }
    await replaceDir(temp, final, runtimeDir, sleep);
  } catch (error) {
    await removeTree(temp).catch(() => {});
    throw error instanceof RuntimeError ? error : fromFsError(error);
  }
  return final;
}

// Puts `from` at `to`; a folder already there goes to .trash-<rand> first and is deleted
async function replaceDir(from, to, runtimeDir, sleep) {
  let trash = null;
  try {
    await fs.promises.stat(to);
    trash = path.join(runtimeDir, trashDirName());
    await renameWithRetry(to, trash, { sleep });
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  await renameWithRetry(from, to, { sleep });
  if (trash) await removeTree(trash).catch(() => {});
}

// ---- verification (Repair) --------------------------------------------------------------------

// Runs `verify` on an installed pack. Resolves {ok, problem, missing, changed, extra}.
export async function verifyPack({ spawn, python, script, packDir, pack, signal, onProgress, startReason }) {
  let report = null;
  const result = await runHelper({
    spawn,
    python,
    args: ['-I', '-B', '-u', script, 'verify', '--dir', packDir, '--expect-id', pack.id, '--expect-kind', pack.kind],
    cwd: path.dirname(script),
    signal,
    startReason,
    onLine: (line) => {
      if (line.phase === 'verify') report = line;
      else if (line.phase === 'verifying') onProgress?.({ bytes: line.bytes ?? 0, files: line.files ?? 0 });
    },
  });
  if (report) {
    return {
      ok: report.ok === true,
      problem: report.problem ?? null,
      missing: report.missing ?? [],
      changed: report.changed ?? [],
      extra: report.extra ?? [],
    };
  }
  // no report: the check itself did not work, which says nothing about the pack
  throw new RuntimeError('io_error', result.errorLine?.detail ?? `The verification helper ended with code ${result.code} without a report. ${result.stderrTail}`.trim());
}

// ---- the quick check (every start, in Node) -------------------------------------------------

async function readJson(file) {
  return JSON.parse(await fs.promises.readFile(file, 'utf8'));
}

// "a/b/c" inside the pack folder, nothing else (the rule in names.js, the same one the extractor applies)
function sentinelPath(packDir, relative) {
  return isSafeRelativePosixPath(relative) ? path.join(packDir, ...relative.split('/')) : null;
}

const isCountValue = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

// {ok: true, bytes} or {ok: false, reason}: the marker is there with the right id and kind, and the
// sentinel files have their sizes
export async function checkPackQuick(runtimeDir, { kind, id }) {
  const packDir = path.join(runtimeDir, packDirName(kind, id));
  let marker;
  try {
    marker = await readJson(path.join(packDir, PACK_MARKER));
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'pack_missing' : 'marker_unreadable' };
  }
  if (!marker || marker.schema !== 1 || marker.id !== id || marker.kind !== kind) return { ok: false, reason: 'marker_mismatch' };
  const sentinels = Array.isArray(marker.sentinels) ? marker.sentinels : null;
  if (!sentinels) return { ok: false, reason: 'marker_mismatch' };
  for (const sentinel of sentinels) {
    const file = sentinel && typeof sentinel === 'object' ? sentinelPath(packDir, sentinel.path) : null;
    if (!file || !isCountValue(sentinel.size)) return { ok: false, reason: 'marker_mismatch' };
    try {
      const stats = await fs.promises.stat(file);
      if (!stats.isFile() || stats.size !== sentinel.size) return { ok: false, reason: 'sentinel_changed' };
    } catch {
      return { ok: false, reason: 'sentinel_missing' };
    }
  }
  return { ok: true, bytes: Number.isFinite(marker.bytes) ? marker.bytes : 0 };
}

// Which packs of the manifest are installed (quick check), and how many bytes all pack folders hold
export async function scanInstalled(runtimeDir, manifest) {
  const keys = new Set();
  for (const pack of Object.values(manifest?.packs ?? {})) {
    if ((await checkPackQuick(runtimeDir, pack)).ok) keys.add(pack.key);
  }
  let bytes = 0;
  let entries = [];
  try {
    entries = await fs.promises.readdir(runtimeDir, { withFileTypes: true });
  } catch {
    // no runtime folder yet
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !PACK_DIR_PATTERN.test(entry.name)) continue;
    try {
      const marker = await readJson(path.join(runtimeDir, entry.name, PACK_MARKER));
      if (Number.isFinite(marker?.bytes)) bytes += marker.bytes;
    } catch {
      // not a pack we can size
    }
  }
  return { keys, bytes };
}

// ---- current.json ---------------------------------------------------------------------------

export function currentFor(manifest, variant) {
  const info = manifest.variants[variant];
  return {
    schema: 1,
    variant,
    engine: info.engine,
    packs: variantPacks(manifest, variant).map((pack) => ({ kind: pack.kind, id: pack.id, dir: pack.key })),
  };
}

// Written last and atomically: the backend and the next quick check read it
export async function writeCurrent(runtimeDir, manifest, variant) {
  const current = currentFor(manifest, variant);
  try {
    await fs.promises.mkdir(runtimeDir, { recursive: true });
    await writeFileAtomic(currentFile(runtimeDir), JSON.stringify(current, null, 2));
  } catch (error) {
    throw fromFsError(error);
  }
  return current;
}

export async function readCurrent(runtimeDir) {
  try {
    const current = await readJson(currentFile(runtimeDir));
    if (current?.schema === 1 && typeof current.variant === 'string' && Array.isArray(current.packs)) return current;
  } catch {
    // none or damaged
  }
  return null;
}

// The state at start: current.json names a variant of this manifest, with exactly this manifest's
// packs, and every pack passes the quick check. {ok: true, variant} or {ok: false, reason}.
export async function quickCheck(runtimeDir, manifest) {
  const current = await readCurrent(runtimeDir);
  if (!current) return { ok: false, reason: 'no_current' };
  if (!Object.hasOwn(manifest.variants, current.variant)) return { ok: false, reason: 'unknown_variant' };
  const expected = currentFor(manifest, current.variant);
  const same =
    current.engine === expected.engine &&
    current.packs.length === expected.packs.length &&
    expected.packs.every((pack, index) => {
      const have = current.packs[index];
      return have?.kind === pack.kind && have?.id === pack.id && have?.dir === pack.dir;
    });
  if (!same) return { ok: false, reason: 'packs_changed', variant: current.variant };
  for (const pack of variantPacks(manifest, current.variant)) {
    const result = await checkPackQuick(runtimeDir, pack);
    if (!result.ok) return { ok: false, reason: result.reason, variant: current.variant };
  }
  return { ok: true, variant: current.variant, current: expected };
}

// ---- clean-up ---------------------------------------------------------------------------------

// Leftovers of an interrupted extraction or removal
export async function cleanupLeftovers(runtimeDir) {
  let entries = [];
  try {
    entries = await fs.promises.readdir(runtimeDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    if (name.startsWith('.tmp-') || name.startsWith('.trash-')) {
      await removeTree(path.join(runtimeDir, name)).catch(() => {});
      removed += 1;
    }
  }
  return removed;
}

// Pack folders that are not in `keep` (a Set of folder names). Never anything else in the runtime folder.
export async function listUnusedPacks(runtimeDir, keep) {
  try {
    const entries = await fs.promises.readdir(runtimeDir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && PACK_DIR_PATTERN.test(entry.name) && !keep.has(entry.name)).map((entry) => entry.name);
  } catch {
    return [];
  }
}

// Moves the folders to .trash-<rand> (quick, so a locked file doesn't leave a half-deleted pack) and
// deletes them in the background. Resolves with the deleting promise.
export async function trashPacks(runtimeDir, names, { sleep } = {}) {
  const trashed = [];
  for (const name of names) {
    if (!PACK_DIR_PATTERN.test(name)) continue;
    const trash = path.join(runtimeDir, trashDirName());
    try {
      await renameWithRetry(path.join(runtimeDir, name), trash, { sleep });
      trashed.push(trash);
    } catch {
      // in use or locked: try again at the next start
    }
  }
  return Promise.all(trashed.map((folder) => removeTree(folder).catch(() => {}))).then(() => trashed.length);
}

// ---- files the user already has ---------------------------------------------------------------

/**
 * Matches chosen files to parts by size, then by SHA-256 (never by name).
 * Returns Map(partName -> {path, size}) of the verified ones.
 */
export async function matchLocalFiles({ files, parts, signal, onBytes, hash = hashFile }) {
  const sizes = new Map();
  for (const part of parts) {
    if (!sizes.has(part.size)) sizes.set(part.size, []);
    sizes.get(part.size).push(part);
  }
  const candidates = [];
  for (const file of files) {
    try {
      const stats = await fs.promises.stat(file);
      if (stats.isFile() && sizes.has(stats.size)) candidates.push({ file, size: stats.size, mtimeMs: stats.mtimeMs });
    } catch {
      // unreadable: not a match
    }
  }
  const matched = new Map();
  const total = candidates.reduce((sum, candidate) => sum + candidate.size, 0);
  let done = 0;
  for (const candidate of candidates) {
    throwIfAborted(signal);
    const wanted = sizes.get(candidate.size).filter((part) => !matched.has(part.name));
    if (wanted.length === 0) continue;
    let result;
    try {
      result = await hash(candidate.file, { signal, onBytes: (bytes) => onBytes?.(done + bytes, total) });
    } catch (error) {
      if (error instanceof RuntimeError) throw error;
      continue;
    }
    done += candidate.size;
    const part = wanted.find((item) => item.sha256 === result.sha256);
    if (part) matched.set(part.name, { path: candidate.file, size: candidate.size, mtimeMs: candidate.mtimeMs });
  }
  return matched;
}
