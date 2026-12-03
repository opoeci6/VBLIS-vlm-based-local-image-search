// Starting, stopping and watching the Python backend. The launch spec decides what runs: the dev venv,
// or the bundled Python with the runtime packs (api/runtime_boot.py).
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { describeStartFailure, windowsStartReason } from './appControl.js';

export const LOG_FILE = 'backend.log';
export const LOG_MAX_BYTES = 5 * 1024 * 1024;
export const LOG_MAX_FILES = 5;
export const LOG_TAIL_LINES = 200;
export const STOP_TIMEOUT_MS = 5000;
// runtime_boot.py exits with this code when a pack is missing or doesn't match: offer Repair
export const EXIT_PACK_INVALID = 3;
// ... and with this code when Windows (Smart App Control, an application control policy) blocked a file of a pack
export const EXIT_APP_CONTROL = 4;

// ---- launch specs -----------------------------------------------------------------------------

// The environment of the backend: today's variables. VBLIS_EXIT_WITH_PARENT: the backend exits when its
// stdin pipe closes, which happens even if this process crashes; otherwise it would keep port 8000
// with a token no new window knows.
export function buildBackendEnv({ baseEnv = process.env, token, dataDir, webDir }) {
  const env = { ...baseEnv, VBLIS_API_TOKEN: token, VBLIS_EXIT_WITH_PARENT: '1' };
  if (dataDir) env.VBLIS_DATA_DIR = dataDir;
  if (webDir) env.VBLIS_WEB_DIR = webDir;
  return env;
}

// Dev: the venv of the repository, as before (its working folder is the venv's Scripts folder)
export function devLaunchSpec({ apiDir, env }) {
  const command = path.join(apiDir, '.venv', 'Scripts', 'python.exe');
  return { command, args: [path.join(apiDir, 'main.py')], cwd: path.dirname(command), env };
}

// Bundled (or dev-test) Python + packs. `packs` = [{dir}] base first. The boot script takes the kind
// and the id from each folder name (<kind>-<id>) and looks the folders up inside VBLIS_RUNTIME_DIR, so
// no path with a ";" in it can split the list.
export function runtimeLaunchSpec({ python, apiDir, runtimeDir, packs, engine, variant, env }) {
  const launchEnv = {
    ...env,
    VBLIS_RUNTIME_DIR: runtimeDir,
    VBLIS_PACKS: packs.map((pack) => pack.dir).join(';'),
    VBLIS_ENGINE: engine,
    VBLIS_RUNTIME_VARIANT: variant,
  };
  delete launchEnv.VBLIS_PACK_IDS; // the old variable: a stale one from our own environment must not reach the boot script
  return { command: python, args: ['-I', '-B', '-u', path.join(apiDir, 'runtime_boot.py')], cwd: apiDir, env: launchEnv };
}

// ---- the log file ---------------------------------------------------------------------------

// backend.log, backend.log.1 ... backend.log.<maxFiles-1>; writes are batched. Logging must never
// take the app down, so every failure is swallowed.
export class RotatingLog {
  constructor({ dir, name = LOG_FILE, maxBytes = LOG_MAX_BYTES, maxFiles = LOG_MAX_FILES, flushMs = 200 }) {
    this.dir = dir;
    this.name = name;
    this.maxBytes = maxBytes;
    this.maxFiles = maxFiles;
    this.flushMs = flushMs;
    this.pending = [];
    this.timer = null;
    this.size = null;
  }

  get file() {
    return path.join(this.dir, this.name);
  }

  // text, or the raw bytes a process wrote (kept exactly as they came)
  write(data) {
    this.pending.push(Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.flushMs);
      this.timer.unref?.();
    }
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.pending.length === 0) return;
    let data = Buffer.concat(this.pending);
    this.pending = [];
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      if (this.size === null) {
        try {
          this.size = fs.statSync(this.file).size;
        } catch {
          this.size = 0;
        }
      }
      while (data.length > 0) {
        // a batch that doesn't fit starts a new file, so lines stay whole unless one batch is bigger than a file
        if (this.size > 0 && this.size + data.length > this.maxBytes) this.rotate();
        const slice = data.subarray(0, this.maxBytes - this.size);
        fs.appendFileSync(this.file, slice);
        this.size += slice.length;
        data = data.subarray(slice.length);
      }
    } catch {
      // out of space, a locked file: the log is lost, the app is not
    }
  }

  rotate() {
    const numbered = (index) => path.join(this.dir, `${this.name}.${index}`);
    try {
      fs.rmSync(numbered(this.maxFiles - 1), { force: true });
      for (let index = this.maxFiles - 2; index >= 1; index -= 1) {
        if (fs.existsSync(numbered(index))) fs.renameSync(numbered(index), numbered(index + 1));
      }
      fs.renameSync(this.file, numbered(1));
    } catch {
      try {
        fs.rmSync(this.file, { force: true });
      } catch {
        // keep going
      }
    }
    this.size = 0;
  }
}

// ---- the backend process ---------------------------------------------------------------------

// ANSI escape sequences (colours from transformers, cursor moves from tqdm): CSI sequences and the
// two-character ones
// eslint-disable-next-line no-control-regex -- matching the escape character is the point
const ANSI_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

// A log line as a terminal would show it, for the tail on the "engine stopped" screen: without escape
// sequences, and of a progress bar that redraws itself with "\r" only its last state. backend.log keeps
// the raw bytes.
export function cleanLogLine(line) {
  const plain = line.replace(ANSI_ESCAPE, '');
  if (!plain.includes('\r')) return plain;
  const parts = plain.split('\r').filter((part) => part !== '');
  return parts.length ? parts[parts.length - 1] : '';
}

// A process that could not even be started reports errorCode (python_missing, python_blocked) and, on Windows,
// the reason cmd.exe gives (startReason, replaced by tests).
export function createBackend({ spawn = nodeSpawn, logDir = null, console: out = console, onExit, tailLines = LOG_TAIL_LINES, stopTimeoutMs = STOP_TIMEOUT_MS, flushMs, startReason = windowsStartReason } = {}) {
  const log = logDir ? new RotatingLog({ dir: logDir, flushMs }) : null;
  let child = null;
  let stopping = false;
  let tail = [];
  const partials = { stdout: '', stderr: '' };
  // One decoder per stream: a character split across two chunks is completed by the next one
  let decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };

  const pushLines = (stream, text) => {
    const lines = (partials[stream] + text).split(/\r?\n/);
    partials[stream] = lines.pop();
    for (const line of lines) {
      tail.push(cleanLogLine(line));
      if (tail.length > tailLines) tail.shift();
    }
  };
  const flushPartials = () => {
    for (const stream of ['stdout', 'stderr']) {
      const rest = decoders[stream].end();
      if (rest) pushLines(stream, rest);
      if (partials[stream]) pushLines(stream, '\n');
    }
  };
  const record = (stream, chunk) => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    const text = decoders[stream].write(bytes);
    pushLines(stream, text);
    log?.write(bytes);
    if (text) (stream === 'stderr' ? out.error : out.log)?.call(out, `[Python backend${stream === 'stderr' ? ' error' : ''}]: ${text}`);
  };

  const backend = {
    isRunning: () => child !== null && child.exitCode === null && child.signalCode === null,
    pid: () => child?.pid ?? null,
    logTail: () => [...tail],
    logFile: () => log?.file ?? null,

    // spec: {command, args, cwd, env}
    start(spec) {
      if (backend.isRunning()) throw new Error('The backend is already running.');
      tail = [];
      partials.stdout = '';
      partials.stderr = '';
      decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
      stopping = false;
      out.log?.('Starting Python backend...', spec.command, spec.args, 'cwd:', spec.cwd);
      log?.write(`--- backend start ${new Date().toISOString()} ---\n`);
      let proc;
      try {
        proc = spawn(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      } catch (error) {
        child = null;
        describeStartFailure({ python: spec.command, error, probe: (options) => startReason(options) }).then(({ code, detail }) => {
          record('stderr', `${detail}\n`);
          onExit?.({ code: null, signal: null, error: detail, errorCode: code, logTail: backend.logTail() });
        });
        return;
      }
      child = proc;
      let reported = false;
      const report = (info) => {
        if (reported) return;
        reported = true;
        flushPartials();
        log?.write(`--- backend exit ${new Date().toISOString()} code=${info.code} signal=${info.signal} ---\n`);
        log?.flush();
        // A process we replaced or stopped on purpose is not a crash
        const current = child === proc;
        if (current) child = null;
        if (current && !stopping) onExit?.({ ...info, logTail: backend.logTail() });
      };
      proc.stdin?.on('error', () => {}); // the backend may exit while we hold the pipe
      proc.stdout?.on('data', (chunk) => record('stdout', chunk));
      proc.stderr?.on('data', (chunk) => record('stderr', chunk));
      proc.on('error', (error) => {
        out.error?.('Failed to start python process:', error);
        describeStartFailure({ python: spec.command, error, probe: (options) => startReason(options) }).then(({ code, detail }) => {
          record('stderr', `${detail}\n`);
          report({ code: null, signal: null, error: detail, errorCode: code });
        });
      });
      proc.on('exit', (code, signal) => {
        out.log?.(`Python process exited with code ${code}, signal ${signal}`);
        report({ code, signal, error: null });
      });
    },

    // Kill and wait for the process to end (at most stopTimeoutMs)
    async stop() {
      const proc = child;
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
        child = null;
        return;
      }
      stopping = true;
      const exited = new Promise((resolve) => proc.once('exit', resolve));
      proc.kill();
      let timer;
      await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, stopTimeoutMs); })]);
      clearTimeout(timer);
      if (child === proc) child = null;
      log?.flush();
    },

    // For quitting: no waiting, no report
    killNow() {
      stopping = true;
      child?.kill();
      log?.flush();
    },
  };
  return backend;
}
