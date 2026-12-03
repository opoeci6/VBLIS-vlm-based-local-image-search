import { formatBytes } from '../utils/formatters';

// Text for the runtime screens. Every key is a literal t('runtime:...') call, which src/i18n/catalogs.test.js
// checks against the catalogs. `t` is the translate function of the component.

// The order the cards are shown in.
export const VARIANTS = ['cuda', 'dml', 'cpu'];

export const variantName = (t, variant) => {
  switch (variant) {
    case 'cuda': return t('runtime:variants.cuda.name');
    case 'dml': return t('runtime:variants.dml.name');
    case 'cpu': return t('runtime:variants.cpu.name');
    default: return '';
  }
};

export const variantDescription = (t, variant) => {
  switch (variant) {
    case 'cuda': return t('runtime:variants.cuda.desc');
    case 'dml': return t('runtime:variants.dml.desc');
    case 'cpu': return t('runtime:variants.cpu.desc');
    default: return '';
  }
};

// An exit code as Windows tools show it: small codes in decimal, the rest (crash codes such as 0xC0000005,
// or -1 from a forced stop, which Node reports as 4294967295) as eight hex digits
export const formatExitCode = (code) => {
  if (!Number.isInteger(code)) return String(code);
  if (code >= 0 && code <= 255) return String(code);
  return `0x${(code >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
};

// The detected graphics, each name once (Chromium can report one adapter twice)
export const uniqueGpuNames = (gpus) => [...new Set((gpus ?? []).map((gpu) => gpu?.name).filter(Boolean))];

const isNvidia = (gpu) => /nvidia/i.test(`${gpu?.vendor ?? ''} ${gpu?.name ?? ''}`);

// The one-line reason behind the recommendation, from `recommended` ({ variant, reason, gpus }). An unknown
// reason code gives an empty string.
export const reasonText = (t, recommended) => {
  const gpus = recommended?.gpus ?? [];
  switch (recommended?.reason) {
    case 'nvidia_ok': {
      const gpu = gpus.find(isNvidia) ?? gpus[0];
      return gpu?.name && gpu?.driver
        ? t('runtime:reasons.nvidia_ok', { gpu: gpu.name, driver: gpu.driver })
        : t('runtime:reasons.nvidia_ok_generic');
    }
    case 'nvidia_old_driver': return t('runtime:reasons.nvidia_old_driver');
    case 'nvidia_old_gpu': return t('runtime:reasons.nvidia_old_gpu');
    case 'nvidia_unknown_cc': return t('runtime:reasons.nvidia_unknown_cc');
    case 'amd': return t('runtime:reasons.amd');
    case 'intel_xe': return t('runtime:reasons.intel_xe');
    case 'intel_other': return t('runtime:reasons.intel_other');
    case 'no_gpu': return t('runtime:reasons.no_gpu');
    case 'remote': return t('runtime:reasons.remote');
    case 'old_windows': return t('runtime:reasons.old_windows');
    default: return '';
  }
};

// Smart App Control has no exception for a single app: when the main process found it on, the message says so
const withSmartAppControl = (t, error, text) => (error?.smartAppControl === 'on' ? `${text} ${t('runtime:errors.smart_app_control_on')}` : text);

// The plain-language message of an error code. `state` supplies the numbers for a full disk: what the target
// variant needs while it downloads and unpacks, and what is free.
export const errorText = (t, error, state) => {
  switch (error?.code) {
    case 'network': return t('runtime:errors.network');
    case 'disk_full': {
      const variant = state?.variants?.[state?.target ?? state?.recommended?.variant];
      const needed = (variant?.downloadBytes ?? 0) + (variant?.unpackedBytes ?? 0);
      const free = state?.diskFreeBytes;
      if (typeof free === 'number') return t('runtime:errors.disk_full_free', { needed: formatBytes(needed), free: formatBytes(free) });
      return t('runtime:errors.disk_full', { needed: formatBytes(needed) });
    }
    case 'hash_mismatch': return t('runtime:errors.hash_mismatch');
    case 'corrupt_archive': return t('runtime:errors.corrupt_archive');
    case 'unsafe_member': return t('runtime:errors.unsafe_member');
    case 'too_large': return t('runtime:errors.too_large');
    case 'path_too_long': return t('runtime:errors.path_too_long');
    case 'marker_mismatch': return t('runtime:errors.marker_mismatch');
    case 'io_error': return t('runtime:errors.io_error');
    case 'cancelled': return t('runtime:errors.cancelled');
    case 'no_manifest': return t('runtime:errors.no_manifest');
    case 'pack_invalid': return t('runtime:errors.pack_invalid');
    case 'backend_exited': return t('runtime:errors.backend_exited');
    case 'python_missing': return t('runtime:errors.python_missing');
    case 'python_blocked': return withSmartAppControl(t, error, t('runtime:errors.python_blocked'));
    case 'app_control_blocked': return withSmartAppControl(t, error, t('runtime:errors.app_control_blocked'));
    default: return t('runtime:errors.generic', { code: error?.code ?? '' });
  }
};
