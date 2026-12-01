// Checks a runtime manifest with the app's own validateManifest.
//   node tools/runtime/check_manifest.mjs FILE
// Prints OK and exits 0, or prints the error and exits 1 (2 when the file cannot be read).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const file = process.argv[2];
if (!file || process.argv.length > 3) {
  console.error('usage: node tools/runtime/check_manifest.mjs FILE');
  process.exit(2);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const { validateManifest } = await import(pathToFileURL(path.join(here, '..', '..', 'app', 'electron', 'runtime', 'manifest.js')).href);

let text;
try {
  text = fs.readFileSync(file, 'utf8');
} catch (error) {
  console.error(`cannot read ${file}: ${error.message}`);
  process.exit(2);
}

try {
  const manifest = validateManifest(text);
  console.log(`OK ${file}: ${Object.keys(manifest.packs).length} packs, variants ${Object.keys(manifest.variants).join(', ')}`);
} catch (error) {
  console.error(`${error.name}: ${error.message}`);
  process.exit(1);
}
