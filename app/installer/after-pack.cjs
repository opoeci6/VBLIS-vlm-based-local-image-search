// electron-builder afterPack hook (package.json build.afterPack): fails the build when the packaged
// app could not start its backend. electron-builder only warns when an extraResources folder is
// missing, and a build without VBLIS_RUNTIME_MANIFEST embeds no manifest, so both would otherwise give
// an installer that installs but cannot work.
//
// Checks, in <app>\resources:
//   python\   the bundled Python from tools/runtime/stage_app.py: python.exe, the VC++ runtime DLLs,
//             a precompiled standard library, and no site-packages (the packages come as runtime packs)
//   api\      runtime_boot.py, runtime_extract.py, main.py, their precompiled bytecode, no tests or data
//   web\      index.html
// and that the main-process bundle embeds the manifest named by VBLIS_RUNTIME_MANIFEST (each pack id,
// part hash and the base_url must appear in it) and loads no other local file (package.json "files" lists only main.js and
// preload.mjs).
const fs = require('node:fs');
const path = require('node:path');

const VC_RUNTIME_DLLS = [
  'vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'msvcp140_1.dll',
  'vcruntime140_threads.dll', 'msvcp140_atomic_wait.dll',
];
// What the packaged api folder must never hold (stage_app.py copies an allowlist, this double-checks)
const API_FORBIDDEN = ['.env', 'chroma_data', 'cache', 'data', 'models', 'tests', 'tools', '.venv'];

function hasPyc(dir) {
  const cache = path.join(dir, '__pycache__');
  return fs.existsSync(cache) && fs.readdirSync(cache).some((name) => name.endsWith('.pyc'));
}

function checkResources(resources, problems) {
  const python = path.join(resources, 'python');
  for (const name of ['python.exe', 'python311.dll', ...VC_RUNTIME_DLLS]) {
    if (!fs.existsSync(path.join(python, name))) problems.push(`python\\${name} is missing (run tools/runtime/stage_app.py)`);
  }
  if (!hasPyc(path.join(python, 'Lib'))) problems.push('python\\Lib has no precompiled .pyc (__pycache__ was not copied)');
  if (fs.existsSync(path.join(python, 'Lib', 'site-packages'))) {
    problems.push('python\\Lib\\site-packages exists: this is not the pruned Python from stage_app.py');
  }

  const api = path.join(resources, 'api');
  for (const name of ['runtime_boot.py', 'runtime_extract.py', 'main.py']) {
    if (!fs.existsSync(path.join(api, name))) problems.push(`api\\${name} is missing (run tools/runtime/stage_app.py)`);
  }
  if (!hasPyc(api)) problems.push('api has no precompiled .pyc (__pycache__ was not copied)');
  for (const name of API_FORBIDDEN) {
    if (fs.existsSync(path.join(api, name))) problems.push(`api\\${name} must not be packaged`);
  }

  if (!fs.existsSync(path.join(resources, 'web', 'index.html'))) problems.push('web\\index.html is missing (npm run build)');
}

function checkManifest(appDir, problems) {
  const file = process.env.VBLIS_RUNTIME_MANIFEST;
  if (!file) {
    problems.push('VBLIS_RUNTIME_MANIFEST is not set: set it to the manifest.json for both "npm run build" and electron-builder');
    return;
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    problems.push(`cannot read the manifest ${file}: ${error.message}`);
    return;
  }
  const bundle = path.join(appDir, 'dist-electron', 'main.js');
  let code = '';
  try {
    code = fs.readFileSync(bundle, 'utf8');
  } catch (error) {
    problems.push(`cannot read ${bundle}: ${error.message}`);
    return;
  }
  // Every pack id, part hash and the download address must be in the bundle (string literals survive
  // bundling): pack ids alone don't change with a rebuilt archive or another base_url
  const packs = Object.values(manifest.packs ?? {});
  if (packs.length === 0) problems.push(`${file} lists no packs`);
  const expected = [
    ...packs.map((pack) => pack.id),
    ...packs.flatMap((pack) => (pack.parts ?? []).map((part) => part.sha256)),
    manifest.base_url,
  ];
  const missing = expected.filter((value) => typeof value !== 'string' || !code.includes(value));
  if (missing.length) {
    problems.push(`dist-electron\\main.js does not embed this manifest (${missing.slice(0, 3).join(', ')} not found): run "npm run build" with VBLIS_RUNTIME_MANIFEST set`);
  }
  // The whole main process must be in this one bundle
  const local = code.match(/(?:from\s*|import\(\s*|require\(\s*)["']\.\.?\/[^"']+["']/g);
  if (local) problems.push(`dist-electron\\main.js loads other local files, which are not packaged: ${[...new Set(local)].join(', ')}`);
}

module.exports = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;
  const problems = [];
  checkResources(path.join(context.appOutDir, 'resources'), problems);
  checkManifest(context.packager.info.appDir, problems);
  if (problems.length) {
    throw new Error(`The packaged app is incomplete:\n  - ${problems.join('\n  - ')}`);
  }
  console.log('  • afterPack: python, api, web and the runtime manifest are in place');
};
