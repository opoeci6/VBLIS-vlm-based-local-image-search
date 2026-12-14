// SHA256SUMS.txt is signed in CI with an Ed25519 key; the public half ships in the app (publicKey.js).
// The signature file holds the base64 of the 64-byte signature over the exact bytes of SHA256SUMS.txt.
// Only a file this check accepts is believed: the installer, the runtime manifest and everything else
// are then checked against the hashes it lists.
import crypto from 'node:crypto';
import { UpdateError } from './errors.js';

const LINE = /^([0-9a-f]{64}) {2}([^\s/\\]+)$/;

// Map of file name -> sha256 (lower-case hex). Blank lines are ignored; any other line that is not
// "<64 hex>  <name>" (or a name listed twice) makes the whole file invalid: UpdateError unverified.
export function parseSums(text) {
  const sums = new Map();
  for (const line of String(text).split('\n')) {
    if (line === '') continue;
    const match = LINE.exec(line);
    if (!match) throw new UpdateError('unverified', 'SHA256SUMS.txt has a line that is not "<sha256>  <name>".');
    if (sums.has(match[2])) throw new UpdateError('unverified', `SHA256SUMS.txt lists ${match[2]} twice.`);
    sums.set(match[2], match[1]);
  }
  return sums;
}

// true only for a valid signature by this key. A missing key, a signature that is not 64 bytes, a key
// that is not Ed25519 or any error is false.
export function verifySums({ sumsBytes, signatureText, publicKeyPem }) {
  try {
    if (!publicKeyPem || typeof publicKeyPem !== 'string') return false;
    const key = crypto.createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') return false;
    const signature = Buffer.from(String(signatureText).trim(), 'base64');
    if (signature.length !== 64) return false;
    return crypto.verify(null, sumsBytes, key, signature) === true;
  } catch {
    return false;
  }
}
