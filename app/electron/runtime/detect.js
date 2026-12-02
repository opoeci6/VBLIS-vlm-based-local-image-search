// Which variant to recommend (decision G6): from Chromium's GPU list, nvidia-smi, the Windows build
// and whether this is a remote session. The functions are pure; probeHardware() is the one thin part
// that talks to the machine.
//
// Chromium's supportsDirectML / supportsDx12 flags are ignored on purpose: Stage 0 found them false on
// a machine where DirectML works.
import { execFile as nodeExecFile } from 'node:child_process';

export const VENDOR_NVIDIA = 0x10de;
export const VENDOR_AMD = 0x1002;
export const VENDOR_INTEL = 0x8086;
export const VENDOR_MICROSOFT = 0x1414;

export const MIN_COMPUTE_CAPABILITY = 7.5;
export const MIN_NVIDIA_DRIVER = 580;
export const MIN_WINDOWS_BUILD = 18362; // Windows 10 1903

const toNumber = (value) => {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim()) return Number(value.trim());
  return NaN;
};

export function vendorName(vendorId) {
  switch (toNumber(vendorId)) {
    case VENDOR_NVIDIA:
      return 'nvidia';
    case VENDOR_AMD:
      return 'amd';
    case VENDOR_INTEL:
      return 'intel';
    case VENDOR_MICROSOFT:
      return 'microsoft';
    default:
      return 'other';
  }
}

// Windows reports an NVIDIA driver as 32.0.16.1714: the last digit of the third field and the whole
// fourth field are the NVIDIA version, 6 + 1714 -> 61714 -> 617.14. Returns "617.14" or null.
export function nvidiaVersionFromWindows(driverVersion) {
  if (typeof driverVersion !== 'string') return null;
  const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(driverVersion.trim());
  if (!match) return null;
  const digits = `${match[3].slice(-1)}${match[4].padStart(4, '0')}`;
  return `${Number(digits.slice(0, -2))}.${digits.slice(-2)}`;
}

// "NVIDIA GeForce RTX 3060 Laptop GPU, 617.14, 8.6" per line (csv, noheader)
export function parseNvidiaSmi(text) {
  if (typeof text !== 'string') return [];
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    const fields = line.split(',').map((field) => field.trim());
    if (fields.length < 3) continue;
    const computeCapability = Number(fields[fields.length - 1]);
    const driver = fields[fields.length - 2];
    const name = fields.slice(0, -2).join(', ');
    if (!name || !/^\d+(\.\d+)?$/.test(driver) || !Number.isFinite(computeCapability)) continue;
    entries.push({ name, driver, computeCapability });
  }
  return entries;
}

export function parseWindowsBuild(release) {
  const match = /^\d+\.\d+\.(\d+)/.exec(typeof release === 'string' ? release : '');
  return match ? Number(match[1]) : null;
}

export function isRemoteSession(env) {
  return typeof env?.SESSIONNAME === 'string' && env.SESSIONNAME.toUpperCase().startsWith('RDP-');
}

const isSoftwareAdapter = (device) =>
  vendorName(device.vendorId) === 'microsoft' || /basic render|software|warp/i.test(device.deviceString ?? '');

// The nvidia-smi line that belongs to an NVIDIA adapter: by name, else by position
function matchSmiEntry(device, index, nvidiaCount, smiEntries) {
  const normalise = (text) => String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  const byName = smiEntries.find((entry) => normalise(entry.name) === normalise(device.deviceString));
  if (byName) return byName;
  if (smiEntries.length === nvidiaCount) return smiEntries[index];
  return null;
}

const driverMajor = (driver) => (driver ? parseInt(driver, 10) : NaN);

// Rank of the candidates: the best one decides. NVIDIA that CUDA can use > any other DirectML GPU
// (NVIDIA or AMD) > Intel Iris/Arc > the rest.
const RANK = { cuda: 4, discrete: 3, intelXe: 2, intelOther: 1, none: 0 };

function classify(device, ctx) {
  const vendor = vendorName(device.vendorId);
  const name = device.deviceString ?? '';
  if (vendor === 'nvidia') {
    const smi = matchSmiEntry(device, ctx.nvidiaIndex, ctx.nvidiaCount, ctx.smiEntries);
    const driver = smi?.driver ?? nvidiaVersionFromWindows(device.driverVersion);
    const computeCapability = smi ? smi.computeCapability : null;
    const info = { name, vendor, driver: driver ?? device.driverVersion ?? null, computeCapability };
    const newDriver = driverMajor(driver) >= MIN_NVIDIA_DRIVER;
    if (computeCapability !== null) {
      if (computeCapability < MIN_COMPUTE_CAPABILITY) return { info, variant: 'dml', reason: 'nvidia_old_gpu', rank: RANK.discrete };
      if (newDriver) return { info, variant: 'cuda', reason: 'nvidia_ok', rank: RANK.cuda };
      return { info, variant: 'dml', reason: 'nvidia_old_driver', rank: RANK.discrete };
    }
    // no nvidia-smi: the driver alone decides
    if (newDriver) return { info, variant: 'cuda', reason: 'nvidia_unknown_cc', rank: RANK.cuda - 0.5 };
    return { info, variant: 'dml', reason: 'nvidia_old_driver', rank: RANK.discrete };
  }
  const info = { name, vendor, driver: device.driverVersion ?? null, computeCapability: null };
  if (vendor === 'amd') return { info, variant: 'dml', reason: 'amd', rank: RANK.discrete };
  if (vendor === 'intel') {
    if (/iris|arc/i.test(name)) return { info, variant: 'dml', reason: 'intel_xe', rank: RANK.intelXe };
    return { info, variant: 'cpu', reason: 'intel_other', rank: RANK.intelOther };
  }
  return { info, variant: 'cpu', reason: 'no_gpu', rank: RANK.none };
}

// gpuInfo: app.getGPUInfo('complete'); nvidiaSmi: the text nvidia-smi printed, or null
export function recommendVariant({ gpuInfo, nvidiaSmi = null, windowsBuild = null, remote = false } = {}) {
  const devices = Array.isArray(gpuInfo?.gpuDevice) ? gpuInfo.gpuDevice.filter((device) => device && typeof device === 'object') : [];
  const hardware = devices.filter((device) => !isSoftwareAdapter(device));
  const smiEntries = parseNvidiaSmi(nvidiaSmi);
  const nvidiaCount = hardware.filter((device) => vendorName(device.vendorId) === 'nvidia').length;

  let nvidiaIndex = 0;
  const candidates = hardware.map((device) => {
    const candidate = classify(device, { smiEntries, nvidiaCount, nvidiaIndex });
    if (candidate.info.vendor === 'nvidia') nvidiaIndex += 1;
    return candidate;
  });
  const gpus = candidates.map((candidate) => candidate.info);

  if (windowsBuild !== null && windowsBuild < MIN_WINDOWS_BUILD) return { variant: 'cpu', reason: 'old_windows', gpus };
  if (remote) return { variant: 'cpu', reason: 'remote', gpus };
  // The first of equal rank wins, and Chromium lists the active adapter first
  const best = candidates.reduce((top, candidate) => (!top || candidate.rank > top.rank ? candidate : top), null);
  if (!best || best.rank === RANK.none) return { variant: 'cpu', reason: 'no_gpu', gpus };
  return { variant: best.variant, reason: best.reason, gpus };
}

// ---- the thin part ------------------------------------------------------------------------

// nvidia-smi's output, or null when it is missing, fails or takes more than 5 s
export async function runNvidiaSmi({ execFile = nodeExecFile, env = process.env } = {}) {
  const query = ['--query-gpu=name,driver_version,compute_cap', '--format=csv,noheader'];
  const candidates = ['nvidia-smi'];
  if (env?.SystemRoot) candidates.push(`${env.SystemRoot}\\System32\\nvidia-smi.exe`);
  const attempt = (file) =>
    new Promise((resolve) => {
      try {
        execFile(file, query, { timeout: 5000, windowsHide: true }, (error, stdout) => {
          resolve(error ? null : String(stdout));
        });
      } catch {
        resolve(null);
      }
    });
  for (const file of candidates) {
    const output = await attempt(file);
    if (output !== null) return output;
  }
  return null;
}

export async function probeHardware({ getGPUInfo, release, env = process.env, execFile } = {}) {
  let gpuInfo = null;
  try {
    gpuInfo = await getGPUInfo();
  } catch {
    // no GPU list: the recommendation falls back to the CPU
  }
  const nvidiaSmi = await runNvidiaSmi({ execFile, env });
  return recommendVariant({ gpuInfo, nvidiaSmi, windowsBuild: parseWindowsBuild(release), remote: isRemoteSession(env) });
}
