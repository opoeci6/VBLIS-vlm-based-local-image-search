// Test stand-in for api/runtime_extract.py (same arguments, same JSON lines, same exit codes).
// Mode from FAKE_EXTRACT_MODE: 'ok', 'fail:<exit code>:<error code>', 'silent' (exit 0, no "done"),
// 'slow' (waits so a test can cancel it), 'bad-marker' (a sentinel of the wrong size),
// 'verify-crash' (verify exits 1 and prints nothing).
// Like the real one it needs one --part-sha256 per part and exits 11 (hash_mismatch) on a wrong part.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const [command, ...rest] = process.argv.slice(2);
const mode = process.env.FAKE_EXTRACT_MODE || 'ok';
const say = (object) => process.stdout.write(`${JSON.stringify(object)}\n`);

// "--name value" pairs (--part-sha256 may repeat), then the positional part files
const options = {};
const hashes = [];
const positional = [];
for (let i = 0; i < rest.length; i += 1) {
  if (rest[i].startsWith('--')) {
    const name = rest[i].slice(2);
    const value = rest[i + 1];
    i += 1;
    if (name === 'part-sha256') hashes.push(value);
    else options[name] = value;
  } else {
    positional.push(rest[i]);
  }
}

if (command === 'verify') {
  if (mode === 'verify-crash') process.exit(1);
  const dir = options.dir;
  let ok = false;
  let problem = null;
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(dir, '.vblis-pack.json'), 'utf8'));
    ok = marker.id === options['expect-id'] && fs.existsSync(path.join(dir, 'data.bin')) && !fs.existsSync(path.join(dir, 'DAMAGED'));
    if (!ok) problem = 'damaged';
  } catch {
    problem = 'missing';
  }
  say({ phase: 'verifying', bytes: 10, files: 1 });
  say({ phase: 'verify', ok, quick: false, problem, missing: [], changed: ok ? [] : ['data.bin'], extra: [] });
  process.exit(ok ? 0 : 10);
}

const dest = options.dest;
if (hashes.length !== positional.length) {
  say({ error: 'bad_args', detail: '--part-sha256 is needed once for every part' });
  process.exit(2);
}
for (const [index, file] of positional.entries()) {
  if (!fs.existsSync(file)) {
    say({ error: 'bad_args', detail: `${file} is missing` });
    process.exit(2);
  }
  const actual = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (actual !== hashes[index]) {
    say({ error: 'hash_mismatch', detail: file });
    process.exit(11);
  }
}

if (mode.startsWith('fail:')) {
  const [, exitCode, code] = mode.split(':');
  fs.mkdirSync(dest, { recursive: true });
  say({ phase: 'extract', bytes: 100, files: 1 });
  say({ error: code, detail: `fake ${code}` });
  process.exit(Number(exitCode));
}
if (mode === 'slow') {
  fs.mkdirSync(dest, { recursive: true });
  say({ phase: 'extract', bytes: 100, files: 1 });
  setTimeout(() => process.exit(0), 60_000);
} else {
  const id = options['expect-id'];
  const kind = options['expect-kind'];
  const bytes = Number(options['expect-bytes']);
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'data.bin'), 'hello');
  const sentinelSize = mode === 'bad-marker' ? 99 : 5;
  fs.writeFileSync(
    path.join(dest, '.vblis-pack.json'),
    JSON.stringify({ schema: 1, id, kind, python: '3.11.18', files: 1, bytes, sentinels: [{ path: 'data.bin', size: sentinelSize }] }),
  );
  say({ phase: 'extract', bytes: Math.floor(bytes / 2), files: 1 });
  if (mode !== 'silent') say({ phase: 'done', bytes, files: 1 });
}
