// Starts the downloaded installer so that it outlives this app: detached, no stdio, then unref.
// When Windows refuses to run it as this user (EACCES / UNKNOWN: the installer asks for elevation),
// it is started through elevate.exe, which electron-builder puts into resources\ for the same purpose.
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const NEEDS_ELEVATION = new Set(['EACCES', 'UNKNOWN']);

export function createInstallerSpawner({ spawn = nodeSpawn, existsSync = fs.existsSync, resourcesPath = process.resourcesPath } = {}) {
  // Resolves true once the process exists; rejects with the spawn error
  const run = (command, args) =>
    new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: false });
      } catch (error) {
        reject(error);
        return;
      }
      child.once('error', reject);
      child.once('spawn', () => {
        child.removeListener('error', reject);
        child.on('error', () => {}); // an error after the start is the installer's business
        child.unref();
        resolve(true);
      });
    });

  return async function spawnInstaller(file, args) {
    try {
      return await run(file, args);
    } catch (error) {
      if (!NEEDS_ELEVATION.has(error?.code) || !resourcesPath) throw error;
      const elevate = path.join(resourcesPath, 'elevate.exe');
      if (!existsSync(elevate)) throw error;
      return run(elevate, [file, ...args]);
    }
  };
}
