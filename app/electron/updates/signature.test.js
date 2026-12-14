// @vitest-environment node
// Throwaway keys only: the real public key (publicKey.js) is never used here.
import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { parseSums, verifySums } from './signature.js';
import { UpdateError } from './errors.js';

const makeKey = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return { privateKey, pem: publicKey.export({ type: 'spki', format: 'pem' }) };
};
const sign = (privateKey, bytes) => `${crypto.sign(null, bytes, privateKey).toString('base64')}\n`;

const HASH_A = 'a'.repeat(64);
const HASH_B = '0123456789abcdef'.repeat(4);

describe('verifySums', () => {
  const sums = Buffer.from(`${HASH_A}  VBLIS-Setup-0.10.1.exe\n${HASH_B}  runtime-manifest.json\n`);

  it('accepts a good signature', () => {
    const key = makeKey();
    expect(verifySums({ sumsBytes: sums, signatureText: sign(key.privateKey, sums), publicKeyPem: key.pem })).toBe(true);
  });

  it('accepts the signature without its trailing newline or with CRLF', () => {
    const key = makeKey();
    const text = sign(key.privateKey, sums).trim();
    expect(verifySums({ sumsBytes: sums, signatureText: text, publicKeyPem: key.pem })).toBe(true);
    expect(verifySums({ sumsBytes: sums, signatureText: `${text}\r\n`, publicKeyPem: key.pem })).toBe(true);
  });

  it('rejects sums that were changed by one byte', () => {
    const key = makeKey();
    const signature = sign(key.privateKey, sums);
    const tampered = Buffer.from(sums);
    tampered[0] ^= 1;
    expect(verifySums({ sumsBytes: tampered, signatureText: signature, publicKeyPem: key.pem })).toBe(false);
    expect(verifySums({ sumsBytes: Buffer.concat([sums, Buffer.from('\n')]), signatureText: signature, publicKeyPem: key.pem })).toBe(false);
  });

  it('rejects a signature by another key', () => {
    const signer = makeKey();
    const other = makeKey();
    expect(verifySums({ sumsBytes: sums, signatureText: sign(signer.privateKey, sums), publicKeyPem: other.pem })).toBe(false);
  });

  it('rejects everything when there is no key', () => {
    const key = makeKey();
    const signature = sign(key.privateKey, sums);
    for (const publicKeyPem of [null, undefined, '', 42]) {
      expect(verifySums({ sumsBytes: sums, signatureText: signature, publicKeyPem })).toBe(false);
    }
  });

  it('rejects a key that is not a key, or not Ed25519', () => {
    const key = makeKey();
    const signature = sign(key.privateKey, sums);
    expect(verifySums({ sumsBytes: sums, signatureText: signature, publicKeyPem: 'not a pem' })).toBe(false);
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    expect(
      verifySums({ sumsBytes: sums, signatureText: signature, publicKeyPem: rsa.publicKey.export({ type: 'spki', format: 'pem' }) }),
    ).toBe(false);
  });

  it('rejects bad base64 and signatures that are not 64 bytes', () => {
    const key = makeKey();
    const good = crypto.sign(null, sums, key.privateKey);
    const attempts = [
      '',
      '   ',
      '!!!not base64!!!',
      good.subarray(0, 63).toString('base64'),
      Buffer.concat([good, Buffer.from([0])]).toString('base64'),
      good.toString('base64').slice(0, 40),
    ];
    for (const signatureText of attempts) {
      expect(verifySums({ sumsBytes: sums, signatureText, publicKeyPem: key.pem }), JSON.stringify(signatureText)).toBe(false);
    }
  });

  it('does not throw for odd input', () => {
    expect(verifySums({ sumsBytes: null, signatureText: null, publicKeyPem: makeKey().pem })).toBe(false);
    expect(verifySums({})).toBe(false);
  });
});

describe('parseSums', () => {
  it('reads name -> hash and ignores blank lines', () => {
    const map = parseSums(`${HASH_A}  a.exe\n\n${HASH_B}  b.7z\n\n`);
    expect([...map]).toEqual([
      ['a.exe', HASH_A],
      ['b.7z', HASH_B],
    ]);
  });

  it('accepts an empty file', () => {
    expect(parseSums('').size).toBe(0);
    expect(parseSums('\n\n').size).toBe(0);
  });

  it.each([
    ['one space', `${HASH_A} a.exe\n`],
    ['upper-case hex', `${'A'.repeat(64)}  a.exe\n`],
    ['a short hash', `${'a'.repeat(63)}  a.exe\n`],
    ['no name', `${HASH_A}  \n`],
    ['a path', `${HASH_A}  dir/a.exe\n`],
    ['a backslash path', `${HASH_A}  dir\\a.exe\n`],
    ['a binary marker', `${HASH_A} *a.exe\n`],
    ['CRLF', `${HASH_A}  a.exe\r\n`],
    ['garbage', 'hello\n'],
    ['trailing space', `${HASH_A}  a.exe \n`],
    ['a good line and a bad one', `${HASH_A}  a.exe\nnope\n`],
    ['a name twice', `${HASH_A}  a.exe\n${HASH_B}  a.exe\n`],
  ])('makes the whole file invalid for %s', (_label, text) => {
    expect(() => parseSums(text)).toThrow(UpdateError);
    try {
      parseSums(text);
    } catch (error) {
      expect(error.code).toBe('unverified');
    }
  });
});
