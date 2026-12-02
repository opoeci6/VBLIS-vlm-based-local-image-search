// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  isRemoteSession,
  nvidiaVersionFromWindows,
  parseNvidiaSmi,
  parseWindowsBuild,
  probeHardware,
  recommendVariant,
  runNvidiaSmi,
} from './detect.js';

const gpu = (vendorId, deviceString, driverVersion, extra = {}) => ({ vendorId, deviceId: 1, deviceString, driverVersion, active: false, ...extra });
const nvidia = (name, driverVersion = '32.0.15.8180') => gpu(0x10de, name, driverVersion);
const amd = (name = 'AMD Radeon RX 6600', driverVersion = '31.0.21001.1') => gpu(0x1002, name, driverVersion);
const intel = (name, driverVersion = '31.0.101.5186') => gpu(0x8086, name, driverVersion);
const basic = () => gpu(0x1414, 'Microsoft Basic Render Driver', '10.0.19041.1');

const smi = (name, driver, cc) => `${name}, ${driver}, ${cc}\n`;
const recommend = (devices, nvidiaSmi = null, extra = {}) =>
  recommendVariant({ gpuInfo: { gpuDevice: devices }, nvidiaSmi, windowsBuild: 19044, remote: false, ...extra });

describe('nvidiaVersionFromWindows', () => {
  it.each([
    ['32.0.16.1714', '617.14'],
    ['31.0.15.5123', '551.23'],
    ['32.0.15.8180', '581.80'],
    ['30.0.14.7168', '471.68'],
    ['32.0.15.6094', '560.94'],
  ])('%s is NVIDIA %s', (windows, nvidiaVersion) => {
    expect(nvidiaVersionFromWindows(windows)).toBe(nvidiaVersion);
  });

  it.each([[''], ['abc'], ['1.2.3'], [null], [undefined], [12]])('gives null for %j', (value) => {
    expect(nvidiaVersionFromWindows(value)).toBeNull();
  });
});

describe('parseNvidiaSmi', () => {
  it('reads the csv lines', () => {
    expect(parseNvidiaSmi('NVIDIA GeForce RTX 3060 Laptop GPU, 617.14, 8.6\r\nNVIDIA GeForce GTX 1050, 472.12, 6.1\r\n')).toEqual([
      { name: 'NVIDIA GeForce RTX 3060 Laptop GPU', driver: '617.14', computeCapability: 8.6 },
      { name: 'NVIDIA GeForce GTX 1050', driver: '472.12', computeCapability: 6.1 },
    ]);
  });

  it.each([[null], [''], ['No devices were found'], ['Name, [N/A], [N/A]'], ['a, b'], [42]])('skips %j', (text) => {
    expect(parseNvidiaSmi(text)).toEqual([]);
  });

  it('keeps a comma inside the name', () => {
    expect(parseNvidiaSmi('Tesla T4, rev 2, 581.15, 7.5')[0].name).toBe('Tesla T4, rev 2');
  });
});

describe('helpers', () => {
  it('reads the Windows build', () => {
    expect(parseWindowsBuild('10.0.19044')).toBe(19044);
    expect(parseWindowsBuild('10.0.22631')).toBe(22631);
    expect(parseWindowsBuild('weird')).toBeNull();
  });

  it('knows a remote session', () => {
    expect(isRemoteSession({ SESSIONNAME: 'RDP-Tcp#3' })).toBe(true);
    expect(isRemoteSession({ SESSIONNAME: 'Console' })).toBe(false);
    expect(isRemoteSession({})).toBe(false);
  });
});

describe('recommendVariant', () => {
  it("picks cuda on this laptop's values (Iris Xe + RTX 3060, driver 617.14)", () => {
    const result = recommend(
      [intel('Intel(R) Iris(R) Xe Graphics', '32.0.101.7088'), nvidia('NVIDIA GeForce RTX 3060 Laptop GPU', '32.0.16.1714')],
      smi('NVIDIA GeForce RTX 3060 Laptop GPU', '617.14', '8.6'),
    );
    expect(result.variant).toBe('cuda');
    expect(result.reason).toBe('nvidia_ok');
    expect(result.gpus).toEqual([
      { name: 'Intel(R) Iris(R) Xe Graphics', vendor: 'intel', driver: '32.0.101.7088', computeCapability: null },
      { name: 'NVIDIA GeForce RTX 3060 Laptop GPU', vendor: 'nvidia', driver: '617.14', computeCapability: 8.6 },
    ]);
  });

  it.each([
    ['a new NVIDIA GPU with a new driver', [nvidia('NVIDIA GeForce RTX 4070')], smi('NVIDIA GeForce RTX 4070', '581.80', '8.9'), 'cuda', 'nvidia_ok'],
    ['a Turing GPU (7.5) exactly', [nvidia('NVIDIA GeForce RTX 2060')], smi('NVIDIA GeForce RTX 2060', '580.00', '7.5'), 'cuda', 'nvidia_ok'],
    ['a new GPU with an older driver', [nvidia('NVIDIA GeForce RTX 3050')], smi('NVIDIA GeForce RTX 3050', '551.23', '8.6'), 'dml', 'nvidia_old_driver'],
    ['driver 579.99', [nvidia('NVIDIA GeForce RTX 3050')], smi('NVIDIA GeForce RTX 3050', '579.99', '8.6'), 'dml', 'nvidia_old_driver'],
    ['a Pascal GPU on a new driver (R580 still drives it, CUDA 13 does not)', [nvidia('NVIDIA GeForce GTX 1060')], smi('NVIDIA GeForce GTX 1060', '581.80', '6.1'), 'dml', 'nvidia_old_gpu'],
    ['compute capability 7.0 (Volta)', [nvidia('NVIDIA TITAN V')], smi('NVIDIA TITAN V', '581.80', '7.0'), 'dml', 'nvidia_old_gpu'],
    ['NVIDIA without nvidia-smi, new driver', [nvidia('NVIDIA GeForce RTX 3060', '32.0.15.8180')], null, 'cuda', 'nvidia_unknown_cc'],
    ['NVIDIA without nvidia-smi, old driver', [nvidia('NVIDIA GeForce RTX 3060', '31.0.15.5123')], null, 'dml', 'nvidia_old_driver'],
    ['NVIDIA with unparsable nvidia-smi output', [nvidia('NVIDIA GeForce RTX 3060', '32.0.15.8180')], 'garbage', 'cuda', 'nvidia_unknown_cc'],
    ['AMD', [amd()], null, 'dml', 'amd'],
    ['Intel Iris Xe', [intel('Intel(R) Iris(R) Xe Graphics')], null, 'dml', 'intel_xe'],
    ['Intel Arc', [intel('Intel(R) Arc(TM) A770 Graphics')], null, 'dml', 'intel_xe'],
    ['Intel UHD', [intel('Intel(R) UHD Graphics 630')], null, 'cpu', 'intel_other'],
    ['only the Basic Render Driver', [basic()], null, 'cpu', 'no_gpu'],
    ['no GPU at all', [], null, 'cpu', 'no_gpu'],
    ['an unknown vendor', [gpu(0x5143, 'Qualcomm Adreno', '1.0.0.0')], null, 'cpu', 'no_gpu'],
  ])('%s', (_label, devices, nvidiaSmi, variant, reason) => {
    const result = recommend(devices, nvidiaSmi);
    expect({ variant: result.variant, reason: result.reason }).toEqual({ variant, reason });
  });

  it('ignores Chromium\'s DirectML flags', () => {
    const result = recommendVariant({
      gpuInfo: { gpuDevice: [amd()], auxAttributes: { supportsDirectML: false, supportsDx12: false } },
      windowsBuild: 19044,
    });
    expect(result.variant).toBe('dml');
  });

  it('goes to the CPU on an old Windows or a remote session, whatever the GPU', () => {
    const devices = [nvidia('NVIDIA GeForce RTX 4070')];
    const nvidiaSmi = smi('NVIDIA GeForce RTX 4070', '581.80', '8.9');
    expect(recommend(devices, nvidiaSmi, { windowsBuild: 17763 })).toMatchObject({ variant: 'cpu', reason: 'old_windows' });
    expect(recommend(devices, nvidiaSmi, { windowsBuild: 18362 })).toMatchObject({ variant: 'cuda' });
    expect(recommend(devices, nvidiaSmi, { remote: true })).toMatchObject({ variant: 'cpu', reason: 'remote' });
    expect(recommend(devices, nvidiaSmi, { windowsBuild: null })).toMatchObject({ variant: 'cuda' });
  });

  it('picks the best of several GPUs', () => {
    const iris = intel('Intel(R) Iris(R) Xe Graphics');
    const uhd = intel('Intel(R) UHD Graphics 620');
    // NVIDIA that CUDA can use beats everything
    expect(recommend([iris, nvidia('NVIDIA GeForce RTX 4070')], smi('NVIDIA GeForce RTX 4070', '581.80', '8.9')).reason).toBe('nvidia_ok');
    // an old NVIDIA GPU (dml) beats an Intel Iris
    expect(recommend([iris, nvidia('NVIDIA GeForce GTX 1050')], smi('NVIDIA GeForce GTX 1050', '581.80', '6.1')).reason).toBe('nvidia_old_gpu');
    // AMD beats Iris, Iris beats other Intel
    expect(recommend([iris, amd()]).reason).toBe('amd');
    expect(recommend([uhd, iris]).reason).toBe('intel_xe');
    expect(recommend([uhd, basic()]).reason).toBe('intel_other');
    // a software adapter next to a real GPU is ignored
    expect(recommend([basic(), amd()]).gpus).toHaveLength(1);
  });

  it('matches two NVIDIA GPUs to their nvidia-smi lines by name', () => {
    const result = recommend(
      [nvidia('NVIDIA GeForce GTX 1050'), nvidia('NVIDIA GeForce RTX 3060')],
      `${smi('NVIDIA GeForce RTX 3060', '581.80', '8.6')}${smi('NVIDIA GeForce GTX 1050', '581.80', '6.1')}`,
    );
    expect(result.gpus.map((item) => item.computeCapability)).toEqual([6.1, 8.6]);
    expect(result.reason).toBe('nvidia_ok');
  });

  it('survives a missing or odd GPU list', () => {
    expect(recommendVariant({})).toMatchObject({ variant: 'cpu', reason: 'no_gpu', gpus: [] });
    expect(recommendVariant({ gpuInfo: { gpuDevice: [null, 'x', {}] } })).toMatchObject({ variant: 'cpu' });
  });
});

describe('the probe', () => {
  const fakeExec = (output) => (file, args, options, callback) => {
    expect(args).toEqual(['--query-gpu=name,driver_version,compute_cap', '--format=csv,noheader']);
    expect(options).toMatchObject({ timeout: 5000, windowsHide: true });
    if (output === null) callback(new Error('not found'));
    else callback(null, output);
  };

  it('runs nvidia-smi and decides', async () => {
    const result = await probeHardware({
      getGPUInfo: async () => ({ gpuDevice: [nvidia('NVIDIA GeForce RTX 3060 Laptop GPU', '32.0.16.1714')] }),
      release: '10.0.19044',
      env: {},
      execFile: fakeExec('NVIDIA GeForce RTX 3060 Laptop GPU, 617.14, 8.6\r\n'),
    });
    expect(result).toMatchObject({ variant: 'cuda', reason: 'nvidia_ok' });
  });

  it('treats a missing nvidia-smi as no output, and a failing GPU query as no GPU', async () => {
    expect(await runNvidiaSmi({ execFile: fakeExec(null), env: { SystemRoot: 'C:\\Windows' } })).toBeNull();
    const result = await probeHardware({
      getGPUInfo: async () => {
        throw new Error('no gpu process');
      },
      release: '10.0.19044',
      env: {},
      execFile: fakeExec(null),
    });
    expect(result).toMatchObject({ variant: 'cpu', reason: 'no_gpu' });
  });

  it('applies the Windows build and the remote session', async () => {
    const getGPUInfo = async () => ({ gpuDevice: [amd()] });
    expect((await probeHardware({ getGPUInfo, release: '10.0.17763', env: {}, execFile: fakeExec(null) })).reason).toBe('old_windows');
    expect((await probeHardware({ getGPUInfo, release: '10.0.19044', env: { SESSIONNAME: 'RDP-Tcp#1' }, execFile: fakeExec(null) })).reason).toBe('remote');
  });
});
