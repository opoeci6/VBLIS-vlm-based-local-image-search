// @vitest-environment node
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { describeStartFailure, smartAppControlState, startErrorCode, windowsStartReason } from './appControl.js';

// A fake child process: `script(child)` decides what it prints and when it ends
function fakeSpawn(script) {
  const calls = [];
  const spawn = vi.fn((file, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
    calls.push({ file, args, options, child });
    queueMicrotask(() => script(child));
    return child;
  });
  return { spawn, calls };
}

describe('startErrorCode', () => {
  it('calls a missing file python_missing and every other start failure python_blocked', () => {
    expect(startErrorCode({ code: 'ENOENT' })).toBe('python_missing');
    for (const code of ['UNKNOWN', 'EACCES', 'EPERM', 'EFTYPE', undefined]) {
      expect(startErrorCode({ code })).toBe('python_blocked');
    }
    expect(startErrorCode(null)).toBe('python_blocked');
  });
});

describe('windowsStartReason', () => {
  const python = 'D:\\VBLIS\\resources\\python\\python.exe';

  it('runs the program through cmd.exe with the quotes kept, and returns what Windows printed', async () => {
    const { spawn, calls } = fakeSpawn((child) => {
      child.stderr.emit('data', Buffer.from('An Application Control policy\r\nhas blocked this file.\r\n', 'utf8'));
      child.emit('close', 1);
    });
    const reason = await windowsStartReason({ python, spawn, platform: 'win32' });
    expect(reason).toBe('An Application Control policy has blocked this file.');
    expect(calls).toHaveLength(1);
    expect(calls[0].file).toBe('cmd.exe');
    expect(calls[0].args).toEqual(['/d', '/u', '/s', '/c', `""${python}" -c pass"`]);
    expect(calls[0].options).toMatchObject({ windowsHide: true, windowsVerbatimArguments: true });
  });

  it('decodes the output as UTF-8, also when a character is split across two chunks', async () => {
    const bytes = Buffer.from('应用程序控制策略已阻止此文件。', 'utf8');
    const { spawn } = fakeSpawn((child) => {
      child.stdout.emit('data', bytes.subarray(0, 4));
      child.stderr.emit('data', bytes.subarray(4));
      child.emit('close', 1);
    });
    expect(await windowsStartReason({ python, spawn, platform: 'win32' })).toBe('应用程序控制策略已阻止此文件。');
  });

  it('reads the UTF-16LE text that cmd.exe /U writes, in any language', async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stderr.emit('data', Buffer.from('应用程序控制策略已阻止此文件。\r\n', 'utf16le'));
      child.emit('close', 1);
    });
    expect(await windowsStartReason({ python, spawn, platform: 'win32' })).toBe('应用程序控制策略已阻止此文件。');
  });

  it('keeps at most 300 characters', async () => {
    const { spawn } = fakeSpawn((child) => {
      child.stdout.emit('data', Buffer.from('x'.repeat(1000)));
      child.emit('close', 1);
    });
    expect(await windowsStartReason({ python, spawn, platform: 'win32' })).toHaveLength(300);
  });

  it('returns null when the program ran (no output)', async () => {
    const { spawn } = fakeSpawn((child) => child.emit('close', 0));
    expect(await windowsStartReason({ python, spawn, platform: 'win32' })).toBeNull();
  });

  it('returns null, without spawning, when it is not Windows', async () => {
    const { spawn } = fakeSpawn(() => {});
    expect(await windowsStartReason({ python, spawn, platform: 'linux' })).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('refuses a path with a quote in it, which could end the quoting', async () => {
    const { spawn } = fakeSpawn(() => {});
    expect(await windowsStartReason({ python: 'C:\\a" & calc & "b.exe', spawn, platform: 'win32' })).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('returns null when cmd.exe cannot be started, whether spawn throws or the child reports an error', async () => {
    const throwing = vi.fn(() => {
      throw new Error('boom');
    });
    expect(await windowsStartReason({ python, spawn: throwing, platform: 'win32' })).toBeNull();
    const { spawn } = fakeSpawn((child) => child.emit('error', new Error('spawn cmd.exe ENOENT')));
    expect(await windowsStartReason({ python, spawn, platform: 'win32' })).toBeNull();
  });

  it('gives up after the timeout and stops the child', async () => {
    const { spawn, calls } = fakeSpawn(() => {}); // never ends
    expect(await windowsStartReason({ python, spawn, platform: 'win32', timeoutMs: 20 })).toBeNull();
    expect(calls[0].child.kill).toHaveBeenCalled();
  });
});

describe('smartAppControlState', () => {
  const output = (value) => `\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy\r\n    VerifiedAndReputablePolicyState    REG_DWORD    ${value}\r\n\r\n`;
  const withOutput = (stdout, error = null) => vi.fn((file, args, options, callback) => callback(error, stdout));

  it('asks reg for the value and maps 0, 1 and 2', async () => {
    const execFile = withOutput(output('0x0'));
    expect(await smartAppControlState({ execFile, platform: 'win32' })).toBe('off');
    expect(execFile.mock.calls[0][0]).toBe('reg');
    expect(execFile.mock.calls[0][1]).toEqual(['query', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy', '/v', 'VerifiedAndReputablePolicyState']);
    expect(execFile.mock.calls[0][2]).toMatchObject({ windowsHide: true });
    expect(await smartAppControlState({ execFile: withOutput(output('0x1')), platform: 'win32' })).toBe('on');
    expect(await smartAppControlState({ execFile: withOutput(output('0x2')), platform: 'win32' })).toBe('evaluation');
  });

  it('returns null for another value, garbage, a failed query or a throwing execFile', async () => {
    expect(await smartAppControlState({ execFile: withOutput(output('0x7')), platform: 'win32' })).toBeNull();
    expect(await smartAppControlState({ execFile: withOutput('not the registry'), platform: 'win32' })).toBeNull();
    expect(await smartAppControlState({ execFile: withOutput('', new Error('ERROR: The system was unable to find the specified registry key or value.')), platform: 'win32' })).toBeNull();
    const throwing = vi.fn(() => {
      throw new Error('boom');
    });
    expect(await smartAppControlState({ execFile: throwing, platform: 'win32' })).toBeNull();
  });

  it('returns null, without asking, when it is not Windows', async () => {
    const execFile = withOutput(output('0x1'));
    expect(await smartAppControlState({ execFile, platform: 'darwin' })).toBeNull();
    expect(execFile).not.toHaveBeenCalled();
  });
});

describe('describeStartFailure', () => {
  const python = 'D:\\VBLIS\\resources\\python\\python.exe';

  it('adds the reason Windows gave to a blocked start', async () => {
    const probe = vi.fn(async () => 'An Application Control policy has blocked this file.');
    const result = await describeStartFailure({ python, error: Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' }), probe });
    expect(result).toEqual({
      code: 'python_blocked',
      detail: `Could not start ${python}: spawn UNKNOWN Windows said: An Application Control policy has blocked this file.`,
    });
    expect(probe).toHaveBeenCalledWith({ python });
  });

  it('leaves the reason out when there is none or the probe fails, and does not probe a missing file', async () => {
    const error = Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
    expect(await describeStartFailure({ python, error, probe: async () => null })).toEqual({ code: 'python_blocked', detail: `Could not start ${python}: spawn UNKNOWN` });
    expect(await describeStartFailure({ python, error, probe: async () => { throw new Error('x'); } })).toMatchObject({ code: 'python_blocked' });
    const probe = vi.fn();
    expect(await describeStartFailure({ python, error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), probe })).toEqual({ code: 'python_missing', detail: `Could not start ${python}: spawn ENOENT` });
    expect(probe).not.toHaveBeenCalled();
  });
});
