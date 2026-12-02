// Folder and file names of the runtime (formats are fixed together with api/runtime_boot.py)
import path from 'node:path';
import crypto from 'node:crypto';

export const RUNTIME_DIR_NAME = 'runtime';
export const CURRENT_FILE = 'current.json';
export const PACK_MARKER = '.vblis-pack.json';

export const runtimeDir = (dataDir) => path.join(dataDir, RUNTIME_DIR_NAME);
export const downloadsDir = (dataDir) => path.join(runtimeDir(dataDir), 'downloads');
export const logsDir = (dataDir) => path.join(dataDir, 'logs');
export const currentFile = (runtimeFolder) => path.join(runtimeFolder, CURRENT_FILE);

export const packDirName = (kind, id) => `${kind}-${id}`;

const randomSuffix = () => crypto.randomBytes(4).toString('hex');
export const tempDirName = (id) => `.tmp-${id}-${randomSuffix()}`;
export const trashDirName = () => `.trash-${randomSuffix()}`;

// A folder that looks like an installed pack: <kind>-<16 hex>
export const PACK_DIR_PATTERN = /^(base|torch-cuda|torch-cpu|ort-dml)-[0-9a-f]{16}$/;
