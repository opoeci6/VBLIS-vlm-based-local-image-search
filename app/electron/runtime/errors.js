// The error codes of the runtime manager. The renderer translates by code, detail is for the log.
export const ERROR_CODES = [
  'network',
  'disk_full',
  'hash_mismatch',
  'corrupt_archive',
  'unsafe_member',
  'too_large',
  'path_too_long',
  'marker_mismatch',
  'io_error',
  'cancelled',
  'no_manifest',
  'pack_invalid',
  'backend_exited',
  'python_missing',
  'python_blocked',
  'app_control_blocked',
];

export class RuntimeError extends Error {
  constructor(code, detail = '') {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'RuntimeError';
    this.code = code;
    this.detail = detail;
  }
}

export const cancelledError = () => new RuntimeError('cancelled', 'The operation was cancelled.');

export function throwIfAborted(signal) {
  if (signal?.aborted) throw cancelledError();
}

// An fs error as a RuntimeError: a full disk is its own code
export function fromFsError(error) {
  if (error instanceof RuntimeError) return error;
  const detail = `${error?.code ?? 'error'}: ${error?.message ?? error}`;
  return new RuntimeError(error?.code === 'ENOSPC' || error?.code === 'EDQUOT' ? 'disk_full' : 'io_error', detail);
}
