// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FALLBACK_MARKER, chooseFolders, confirmFallback, isWritableDir } from './dataDir.js';
import { makeTempDir, removeTempDir } from './runtime/test-helpers.js';

const win = path.win32;
const LOCAL = 'C:\\Users\\me\\AppData\\Local';
const APPDATA = 'C:\\Users\\me\\AppData\\Roaming';
const PROGRAM_FILES = 'C:\\Program Files';
const EXE_DIR = 'C:\\Program Files\\VBLIS';
const DATA = `${EXE_DIR}\\VBLIS-data`;
const FALLBACK = `${LOCAL}\\VBLIS-portable`;
const MARKER = `${FALLBACK}\\${FALLBACK_MARKER}`;

// A file system in memory, with Windows paths:
//   readOnly  folders (and what is inside them) where nothing can be created
//   blocked   single folders that can't be created
//   noFiles   folders (and inside) where folders can be made but files can't be written
function fakeFs({ dirs = [], files = [], readOnly = [], blocked = [], noFiles = [] } = {}) {
  const folders = new Set(['C:\\']);
  const addWithParents = (dir) => {
    for (let current = dir; !folders.has(current); current = win.dirname(current)) folders.add(current);
  };
  dirs.forEach(addWithParents);
  files.forEach((file) => addWithParents(win.dirname(file)));
  const fileSet = new Set(files);
  const within = (child, parents) => parents.some((parent) => child === parent || child.startsWith(`${parent}\\`));
  const error = (code) => Object.assign(new Error(code), { code });
  const self = {
    folders,
    files: fileSet,
    written: [],
    existsSync: (file) => folders.has(file) || fileSet.has(file),
    mkdirSync(dir) {
      if (folders.has(dir)) return;
      self.mkdirSync(win.dirname(dir));
      if (within(dir, readOnly) || blocked.includes(dir)) throw error('EPERM');
      folders.add(dir);
    },
    writeFileSync(file) {
      if (!folders.has(win.dirname(file))) throw error('ENOENT');
      if (within(file, readOnly) || within(file, noFiles)) throw error('EPERM');
      fileSet.add(file);
      self.written.push(file);
    },
    unlinkSync(file) {
      if (!fileSet.delete(file)) throw error('ENOENT');
    },
    rmdirSync(dir) {
      if (!folders.has(dir)) throw error('ENOENT');
      const below = (entry) => entry.startsWith(`${dir}\\`);
      if ([...folders].some(below) || [...fileSet].some(below)) throw error('ENOTEMPTY');
      folders.delete(dir);
    },
  };
  return self;
}

const choose = (disk, { env = { LOCALAPPDATA: LOCAL }, isPackaged = true, exeDir = EXE_DIR } = {}) =>
  chooseFolders({ env, isPackaged, execPath: `${exeDir}\\VBLIS.exe`, appData: APPDATA, fs: disk, path: win, pid: 1 });

const installedDisk = (exeDir = EXE_DIR, options = {}) =>
  fakeFs({ ...options, files: [`${exeDir}\\Uninstall VBLIS.exe`] });

describe('dev', () => {
  it('leaves the data folder unset and has its own profile', () => {
    expect(choose(fakeFs(), { isPackaged: false })).toEqual({
      dataDir: null, userDataDir: `${APPDATA}\\VBLIS-dev`, isInstalled: false, error: null, notice: null,
    });
  });

  it('takes VBLIS_DATA_DIR', () => {
    const chosen = choose(fakeFs(), { isPackaged: false, env: { VBLIS_DATA_DIR: 'D:\\scratch' } });
    expect(chosen).toMatchObject({ dataDir: 'D:\\scratch', userDataDir: `${APPDATA}\\VBLIS-dev`, error: null });
  });
});

describe('installed build', () => {
  it('keeps the data in LOCALAPPDATA and the profile in APPDATA, also when installed for all users', () => {
    const disk = installedDisk(EXE_DIR, { readOnly: [PROGRAM_FILES] });
    expect(choose(disk)).toEqual({
      dataDir: `${LOCAL}\\VBLIS`, userDataDir: `${APPDATA}\\VBLIS`, isInstalled: true, error: null, notice: null,
    });
  });

  it('keeps the data out of the install folder', () => {
    const exeDir = `${LOCAL}\\VBLIS`;
    expect(choose(installedDisk(exeDir), { exeDir }).dataDir).toBe(`${LOCAL}\\VBLIS-data`);
    expect(choose(installedDisk(LOCAL), { exeDir: LOCAL }).dataDir).toBe(`${LOCAL}\\VBLIS-data`);
  });

  it('uses APPDATA without LOCALAPPDATA', () => {
    expect(choose(installedDisk(), { env: {} }).dataDir).toBe(`${APPDATA}\\VBLIS`);
  });

  it('takes VBLIS_DATA_DIR', () => {
    const chosen = choose(installedDisk(), { env: { LOCALAPPDATA: LOCAL, VBLIS_DATA_DIR: 'D:\\data' } });
    expect(chosen).toMatchObject({ dataDir: 'D:\\data', userDataDir: `${APPDATA}\\VBLIS`, isInstalled: true, error: null });
  });

  it('cannot start when the profile can not be written', () => {
    const chosen = choose(installedDisk(EXE_DIR, { readOnly: [APPDATA] }));
    expect(chosen.error).toEqual({ reason: 'unwritable', dir: `${APPDATA}\\VBLIS` });
    expect(chosen.notice).toBeNull();
  });
});

describe('portable build', () => {
  it('keeps everything beside the exe', () => {
    const exeDir = 'D:\\tools\\VBLIS';
    expect(choose(fakeFs({ dirs: [exeDir] }), { exeDir })).toEqual({
      dataDir: `${exeDir}\\VBLIS-data`, userDataDir: `${exeDir}\\VBLIS-data\\electron`, isInstalled: false, error: null, notice: null,
    });
  });

  it('uses the folder beside the exe again, and ignores the fallback once it can write there', () => {
    const disk = fakeFs({ dirs: [`${DATA}\\electron`], files: [MARKER] });
    expect(choose(disk)).toMatchObject({ dataDir: DATA, error: null, notice: null });
  });

  it('falls back to LOCALAPPDATA when it can not make its data folder, and says so', () => {
    const disk = fakeFs({ dirs: [EXE_DIR], readOnly: [PROGRAM_FILES] });
    expect(choose(disk)).toEqual({
      dataDir: FALLBACK, userDataDir: `${FALLBACK}\\electron`, isInstalled: false, error: null,
      notice: { dir: FALLBACK, markerFile: MARKER },
    });
    expect(disk.existsSync(DATA)).toBe(false);
  });

  it('does not say it again after the marker was written', () => {
    const disk = fakeFs({ dirs: [EXE_DIR], files: [MARKER], readOnly: [PROGRAM_FILES] });
    expect(choose(disk)).toMatchObject({ dataDir: FALLBACK, error: null, notice: null });
  });

  it('leaves no empty data folder behind when folders can be made but not written', () => {
    const disk = fakeFs({ dirs: [EXE_DIR], noFiles: [EXE_DIR] });
    expect(choose(disk).dataDir).toBe(FALLBACK);
    expect(disk.existsSync(DATA)).toBe(false);
    // or the second start would take it for a used copy
    expect(choose(disk)).toMatchObject({ dataDir: FALLBACK, error: null });
  });

  it.each([
    ['nothing in it can be written', [`${DATA}\\electron`]],
    ['the profile can not be made', [DATA]],
  ])('keeps its existing data folder and stops when %s, fallback or not', (_name, dirs) => {
    const disk = fakeFs({ dirs, files: [MARKER], readOnly: [PROGRAM_FILES] });
    const chosen = choose(disk);
    expect(chosen.error).toEqual({ reason: 'data-read-only', dir: DATA });
    expect(chosen.dataDir).toBe(DATA);
    expect(chosen.notice).toBeNull();
    expect(disk.existsSync(DATA)).toBe(true);
  });

  it('stops when only the profile inside the data folder can be written', () => {
    const disk = fakeFs({ dirs: [`${DATA}\\electron`] });
    const write = disk.writeFileSync;
    disk.writeFileSync = (file) => {
      if (win.dirname(file) === DATA) throw new Error('EPERM');
      write(file);
    };
    expect(choose(disk).error).toEqual({ reason: 'data-read-only', dir: DATA });
  });

  it('stops when neither folder can be written', () => {
    const chosen = choose(fakeFs({ dirs: [EXE_DIR], readOnly: [PROGRAM_FILES, LOCAL] }));
    expect(chosen.error).toEqual({ reason: 'unwritable', dir: `${DATA}\\electron` });
    expect(chosen.notice).toBeNull();
  });

  it('stops without LOCALAPPDATA', () => {
    const disk = fakeFs({ dirs: [EXE_DIR], readOnly: [PROGRAM_FILES] });
    expect(choose(disk, { env: {} }).error).toEqual({ reason: 'unwritable', dir: `${DATA}\\electron` });
  });

  it.each([
    ['is the exe folder', FALLBACK],
    ['lies inside the exe folder', LOCAL],
    ['holds the exe folder', `${FALLBACK}\\VBLIS`],
  ])('does not mix the data with the app when the fallback %s', (_name, exeDir) => {
    const disk = fakeFs({ dirs: [exeDir], blocked: [`${exeDir}\\VBLIS-data`] });
    expect(choose(disk, { exeDir }).error).toEqual({ reason: 'unwritable', dir: `${exeDir}\\VBLIS-data\\electron` });
  });

  it('with VBLIS_DATA_DIR keeps the profile beside the exe and has no fallback', () => {
    const env = { LOCALAPPDATA: LOCAL, VBLIS_DATA_DIR: 'D:\\data' };
    const exeDir = 'D:\\tools\\VBLIS';
    expect(choose(fakeFs({ dirs: [exeDir] }), { env, exeDir })).toMatchObject({
      dataDir: 'D:\\data', userDataDir: `${exeDir}\\VBLIS-data\\electron`, error: null, notice: null,
    });
    const chosen = choose(fakeFs({ dirs: [EXE_DIR], readOnly: [PROGRAM_FILES] }), { env });
    expect(chosen).toMatchObject({ dataDir: 'D:\\data', error: { reason: 'unwritable', dir: `${DATA}\\electron` } });
  });

  it('works on the real file system', () => {
    const exeDir = makeTempDir();
    try {
      const chosen = chooseFolders({ env: {}, isPackaged: true, execPath: path.join(exeDir, 'VBLIS.exe'), appData: exeDir });
      expect(chosen).toMatchObject({ dataDir: path.join(exeDir, 'VBLIS-data'), isInstalled: false, error: null, notice: null });
      expect(fs.readdirSync(chosen.dataDir)).toEqual(['electron']);
      expect(fs.readdirSync(chosen.userDataDir)).toEqual([]);
    } finally {
      removeTempDir(exeDir);
    }
  });
});

describe('isWritableDir', () => {
  it('uses a probe file per process, so two instances started at once both pass', () => {
    const disk = fakeFs();
    const write = disk.writeFileSync;
    let second = null;
    disk.writeFileSync = (file) => {
      write(file);
      // the other instance runs its whole probe between our write and our delete
      if (second === null) {
        second = false;
        second = isWritableDir('C:\\data', { fs: disk, path: win, pid: 2 });
      }
    };
    expect(isWritableDir('C:\\data', { fs: disk, path: win, pid: 1 })).toBe(true);
    expect(second).toBe(true);
    expect(disk.written).toEqual(['C:\\data\\.write-test-1', 'C:\\data\\.write-test-2']);
    expect([...disk.files]).toEqual([]);
  });
});

describe('confirmFallback', () => {
  const notice = { dir: FALLBACK, markerFile: MARKER };
  const text = { title: 'T', message: 'M', detail: 'D', buttons: ['Continue', 'Quit'] };
  const run = async (response, disk = fakeFs({ dirs: [FALLBACK] }), logger = { warn: vi.fn() }) => {
    const showMessageBox = vi.fn(async () => ({ response }));
    const go = await confirmFallback({ notice, text, showMessageBox, fs: disk, logger });
    return { go, disk, showMessageBox, logger };
  };

  it('writes the marker on Continue', async () => {
    const { go, disk, showMessageBox } = await run(0);
    expect(go).toBe(true);
    expect(disk.existsSync(MARKER)).toBe(true);
    // one argument: no parent window
    expect(showMessageBox.mock.calls[0]).toEqual([expect.objectContaining({
      title: 'T', message: 'M', detail: 'D', buttons: ['Continue', 'Quit'], defaultId: 0, cancelId: 1,
    })]);
  });

  it('writes nothing on Quit', async () => {
    const { go, disk } = await run(1);
    expect(go).toBe(false);
    expect(disk.existsSync(MARKER)).toBe(false);
  });

  it('goes on when the marker can not be written', async () => {
    const { go, logger } = await run(0, fakeFs({ dirs: [FALLBACK], noFiles: [FALLBACK] }));
    expect(go).toBe(true);
    expect(logger.warn).toHaveBeenCalledOnce();
  });
});
