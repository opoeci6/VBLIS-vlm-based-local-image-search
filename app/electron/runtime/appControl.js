// Windows application control (Smart App Control, WDAC) refuses unsigned programs and DLLs. The bundled
// Python and the .pyd/.dll files of the runtime packs are unsigned, so a machine with such a policy
// can neither start python.exe (CreateProcess error 4551, which libuv reports as "spawn UNKNOWN") nor
// load a pack's DLL (the "DLL load failed" of runtime_boot.py, exit code 4). This file tells those cases
// apart from a real write failure and asks Windows for the reason. Everything here is main process only
// and never throws; spawn, execFile and platform are injectable for tests.
import { spawn as nodeSpawn, execFile as nodeExecFile } from 'node:child_process';

const REASON_MAX_CHARS = 300;
const PROBE_TIMEOUT_MS = 5000;
const SMART_APP_CONTROL_KEY = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy';
const SMART_APP_CONTROL_VALUE = 'VerifiedAndReputablePolicyState';

// A failure to START a program: a missing file is its own case, every other one (UNKNOWN from error 4551,
// EACCES, EPERM, EFTYPE, ...) means something refused to run it
export const startErrorCode = (error) => (error?.code === 'ENOENT' ? 'python_missing' : 'python_blocked');

const cleanText = (text) => {
  const plain = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, REASON_MAX_CHARS).trim();
  return plain || null;
};

// cmd.exe writes its own messages in the console's legacy code page (GBK on a Chinese Windows), and
// `chcp 65001` does not change that for the instance that runs it. /U makes cmd write them as UTF-16LE, which
// no code page can garble. Plain UTF-8 (a fake in a test, or a future cmd) is read as well.
const decodeOutput = (buffer) => {
  if (buffer.includes(0)) return buffer.subarray(0, buffer.length - (buffer.length % 2)).toString('utf16le');
  return buffer.toString('utf8');
};

/**
 * Starts `python -c pass` through cmd.exe and returns what Windows printed, in its own words (for example
 * "An Application Control policy has blocked this file."), or null: not Windows, nothing printed (the
 * program ran), a failure or a timeout. node can only report "UNKNOWN"; cmd.exe prints the real message.
 */
export function windowsStartReason({ python, spawn = nodeSpawn, platform = process.platform, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    if (platform !== 'win32' || typeof python !== 'string' || !python || python.includes('"')) return resolve(null);
    let settled = false;
    let timer = null;
    let child = null;
    const chunks = [];
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    try {
      child = spawn('cmd.exe', ['/d', '/u', '/s', '/c', `""${python}" -c pass"`], {
        windowsHide: true,
        windowsVerbatimArguments: true, // keeps the quotes as they are; /s takes off the outer pair
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const collect = (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);
      child.on('error', () => finish(null));
      child.on('close', () => finish(cleanText(decodeOutput(Buffer.concat(chunks)))));
      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // already gone
        }
        finish(null);
      }, timeoutMs);
      timer.unref?.();
    } catch {
      finish(null);
    }
  });
}

/**
 * 'off' | 'on' | 'evaluation' | null (not Windows, no such value as on Windows 10, or the query failed).
 * Reads the registry value Windows keeps for Smart App Control: 0 off, 1 on, 2 evaluation mode.
 */
export function smartAppControlState({ execFile = nodeExecFile, platform = process.platform } = {}) {
  return new Promise((resolve) => {
    if (platform !== 'win32') return resolve(null);
    try {
      execFile('reg', ['query', SMART_APP_CONTROL_KEY, '/v', SMART_APP_CONTROL_VALUE], { windowsHide: true, timeout: PROBE_TIMEOUT_MS }, (error, stdout) => {
        if (error) return resolve(null);
        const match = new RegExp(`${SMART_APP_CONTROL_VALUE}\\s+REG_DWORD\\s+0x([0-9a-f]+)`, 'i').exec(String(stdout ?? ''));
        const value = match ? Number.parseInt(match[1], 16) : NaN;
        return resolve(value === 0 ? 'off' : value === 1 ? 'on' : value === 2 ? 'evaluation' : null);
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * {code, detail} for a program that could not be started: the error code (python_missing, python_blocked)
 * and "Could not start <python>: <message>", with " Windows said: <reason>" when cmd.exe has one.
 * `probe` is windowsStartReason (injected by tests).
 */
export async function describeStartFailure({ python, error, probe = windowsStartReason }) {
  const code = startErrorCode(error);
  let detail = `Could not start ${python}: ${error?.message ?? error}`;
  if (code === 'python_blocked') {
    try {
      const reason = await probe({ python });
      if (reason) detail += ` Windows said: ${reason}`;
    } catch {
      // no reason: the first part says enough
    }
  }
  return { code, detail };
}
