// The error codes of the updater. The renderer translates by code, detail is for the log.
//   offline          the network could not be reached
//   unavailable      the server answered, but not with something usable (HTTP error, bad JSON, too large)
//   unverified       the release is not signed (or the signature does not match), or a download does not match its hash
//   no_installer     the release has no installer, or it is not listed in the signed hash list
//   download_failed  the installer could not be downloaded or saved
//   disk_full        no room for the installer
//   busy             the AI engine is installing or changing something: not now
//   install_failed   the installer could not be started
export const UPDATE_ERROR_CODES = [
  'offline',
  'unavailable',
  'unverified',
  'no_installer',
  'download_failed',
  'disk_full',
  'busy',
  'install_failed',
];

export class UpdateError extends Error {
  constructor(code, detail = '') {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'UpdateError';
    this.code = code;
    this.detail = detail;
  }
}
