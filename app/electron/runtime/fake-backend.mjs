// Test stand-in for api/runtime_boot.py: writes the environment it got to <data dir>\backend-env.json,
// then stays alive until its stdin closes (like VBLIS_EXIT_WITH_PARENT) or it is killed.
// Mode from FAKE_BACKEND_MODE: 'run', or 'exit:<code>' to exit at once.
import fs from 'node:fs';
import path from 'node:path';

const keys = ['VBLIS_RUNTIME_DIR', 'VBLIS_PACKS', 'VBLIS_PACK_IDS', 'VBLIS_ENGINE', 'VBLIS_RUNTIME_VARIANT', 'VBLIS_DATA_DIR', 'VBLIS_API_TOKEN', 'VBLIS_EXIT_WITH_PARENT', 'VBLIS_WEB_DIR'];
const dump = Object.fromEntries(keys.map((key) => [key, process.env[key] ?? null]));
dump.argv = process.argv.slice(2);
dump.cwd = process.cwd();
if (process.env.VBLIS_DATA_DIR) fs.writeFileSync(path.join(process.env.VBLIS_DATA_DIR, 'backend-env.json'), JSON.stringify(dump));

const mode = process.env.FAKE_BACKEND_MODE || 'run';
console.log('fake backend started');
if (mode.startsWith('exit:')) {
  console.error('[Runtime] the packs do not match');
  process.exit(Number(mode.split(':')[1]));
}
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
setInterval(() => {}, 1000);
