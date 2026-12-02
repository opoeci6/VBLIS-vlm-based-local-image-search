// @vitest-environment node
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveRuntimeConfig } from './config.js';
import { makeManifest } from './test-helpers.js';

const raw = makeManifest().raw;
const resourcesPath = path.join('C:', 'app', 'resources');
const base = { env: {}, resourcesPath, devApiDir: path.join('repo', 'api'), dataDir: 'C:\\data', exists: () => true };

describe('resolveRuntimeConfig', () => {
  it('keeps dev as it was: the venv, no runtime manager', () => {
    expect(resolveRuntimeConfig({ ...base, isPackaged: false, embedded: raw })).toEqual({ mode: 'dev' });
  });

  it('runs the runtime flow in a packaged build, from the resources folder', () => {
    const config = resolveRuntimeConfig({ ...base, isPackaged: true, embedded: raw });
    expect(config).toMatchObject({
      mode: 'runtime',
      dev: false,
      error: null,
      pythonPath: path.join(resourcesPath, 'python', 'python.exe'),
      apiDir: path.join(resourcesPath, 'api'),
      webDir: path.join(resourcesPath, 'web'),
      dataDir: 'C:\\data',
    });
    expect(config.manifest.schema).toBe(1);
  });

  it('leaves out the web folder when it has no index.html', () => {
    expect(resolveRuntimeConfig({ ...base, isPackaged: true, embedded: raw, exists: () => false }).webDir).toBeNull();
  });

  it.each([[null], [undefined], [{ schema: 1 }], ['junk']])('a packaged build without a valid manifest (%j) says no_manifest', (embedded) => {
    const config = resolveRuntimeConfig({ ...base, isPackaged: true, embedded });
    expect(config).toMatchObject({ mode: 'runtime', manifest: null, error: { code: 'no_manifest' } });
  });

  it('ignores the dev variables when packaged', () => {
    const config = resolveRuntimeConfig({
      ...base,
      isPackaged: true,
      embedded: raw,
      env: { VBLIS_RUNTIME_MANIFEST_FILE: 'x.json', VBLIS_RUNTIME_PYTHON: 'D:\\evil\\python.exe' },
    });
    expect(config.pythonPath).toBe(path.join(resourcesPath, 'python', 'python.exe'));
  });

  describe('dev with VBLIS_RUNTIME_MANIFEST_FILE', () => {
    const env = { VBLIS_RUNTIME_MANIFEST_FILE: 'manifest.json', VBLIS_RUNTIME_PYTHON: 'D:\\py\\python.exe', VBLIS_DATA_DIR: 'D:\\scratch' };
    const readFile = () => JSON.stringify(raw);

    it('uses the file, the Python from the environment and the repository api folder', () => {
      const config = resolveRuntimeConfig({ ...base, isPackaged: false, env, readFile, embedded: null });
      expect(config).toMatchObject({
        mode: 'runtime',
        dev: true,
        error: null,
        pythonPath: 'D:\\py\\python.exe',
        apiDir: base.devApiDir,
        dataDir: 'D:\\scratch',
        webDir: null,
      });
      expect(config.manifest.python).toBe('3.11.18+20261124');
    });

    it('needs a data folder and a Python, and a readable manifest', () => {
      expect(resolveRuntimeConfig({ ...base, isPackaged: false, env: { ...env, VBLIS_DATA_DIR: '' }, readFile }).error).toMatchObject({ code: 'io_error' });
      expect(resolveRuntimeConfig({ ...base, isPackaged: false, env: { ...env, VBLIS_RUNTIME_PYTHON: '' }, readFile }).error).toMatchObject({ code: 'io_error' });
      const broken = resolveRuntimeConfig({
        ...base,
        isPackaged: false,
        env,
        readFile: () => {
          throw new Error('ENOENT');
        },
      });
      expect(broken).toMatchObject({ manifest: null, error: { code: 'no_manifest' } });
    });
  });
});
