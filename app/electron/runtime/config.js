// Decides how the app gets its backend: the old way (dev: the repository's venv) or the runtime flow
// (packaged builds: bundled Python + downloaded packs; dev with VBLIS_RUNTIME_MANIFEST_FILE, for local
// end-to-end tests). Pure apart from reading the manifest file, so it is testable without Electron.
//
// Dev runtime flow, for testing the whole thing on one machine (all three are required):
//   VBLIS_RUNTIME_MANIFEST_FILE  a manifest.json (tools/runtime/make_manifest.py)
//   VBLIS_RUNTIME_PYTHON         the python.exe the packs were built for (the bundled one)
//   VBLIS_DATA_DIR               a scratch data folder; the runtime goes into <dir>\runtime
// plus, optionally, VBLIS_RUNTIME_BASE_URL (e.g. http://127.0.0.1:8123/) to download from a local server.
import fs from 'node:fs';
import path from 'node:path';
import { validateManifest } from './manifest.js';

// Returns {mode: 'dev'} or {mode: 'runtime', manifest, error, pythonPath, apiDir, webDir, dataDir, dev}.
// `error` is {code, detail} when the runtime flow can't even begin (the app then shows it).
export function resolveRuntimeConfig({
  isPackaged,
  env = process.env,
  resourcesPath,
  devApiDir,
  dataDir,
  embedded,
  readFile = (file) => fs.readFileSync(file, 'utf8'),
  exists = fs.existsSync,
}) {
  if (!isPackaged && !env.VBLIS_RUNTIME_MANIFEST_FILE) return { mode: 'dev' };

  let manifest = null;
  let error = null;
  const fail = (code, detail) => {
    error ??= { code, detail };
  };

  if (isPackaged) {
    try {
      manifest = validateManifest(embedded);
    } catch (problem) {
      fail('no_manifest', `This build has no valid runtime manifest: ${problem.message}`);
    }
    const webDir = path.join(resourcesPath, 'web');
    return {
      mode: 'runtime',
      dev: false,
      manifest,
      error,
      pythonPath: path.join(resourcesPath, 'python', 'python.exe'),
      apiDir: path.join(resourcesPath, 'api'),
      webDir: exists(path.join(webDir, 'index.html')) ? webDir : null,
      dataDir: dataDir ?? null,
    };
  }

  try {
    manifest = validateManifest(readFile(env.VBLIS_RUNTIME_MANIFEST_FILE));
  } catch (problem) {
    fail('no_manifest', `Cannot use ${env.VBLIS_RUNTIME_MANIFEST_FILE}: ${problem.message}`);
  }
  if (!env.VBLIS_RUNTIME_PYTHON) fail('io_error', 'VBLIS_RUNTIME_PYTHON is required with VBLIS_RUNTIME_MANIFEST_FILE.');
  if (!env.VBLIS_DATA_DIR) fail('io_error', 'VBLIS_DATA_DIR is required with VBLIS_RUNTIME_MANIFEST_FILE.');
  return {
    mode: 'runtime',
    dev: true,
    manifest,
    error,
    pythonPath: env.VBLIS_RUNTIME_PYTHON || null,
    apiDir: devApiDir,
    webDir: null,
    dataDir: env.VBLIS_DATA_DIR || null,
  };
}
